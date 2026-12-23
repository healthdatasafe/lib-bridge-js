# Changelog

## [Unreleased]

## [0.34.0] - 2026-12-23

### Changed

- **hds-lib 2.119.0 → 2.141.0: the 60 s default request timeout now applies.** hds-lib 2.141.0 sets default timeouts
  on every pryv `Connection`: 60 s per HTTP request for API calls (`api`, `apiOne`, `accessInfo`, ...), 10 min for
  `createEventWith*` uploads, 5 min for `getEventsStreamed`. A request that runs past it rejects with
  `pryv.TimeoutError` instead of hanging for the runtime's own limit (about 300 s on Node). A call's own `timeoutMs`
  wins (0 turns it off). No call in this library is expected to run longer than 60 s per request: its API calls are
  small (single reads by id, `limit: 1` lookups, webhook and stream management, credential writes), and the user
  listing goes through `getEventsStreamed` (5 min). Transitively: pryv 3.23.0 → 3.26.0, @pryv/cmc 3.28.0 → 3.29.0.

## [0.33.7] - 2026-12-12

### Fixed

- **A worker's stop flushes its telemetry** (B-2026-12-12-1). `createBridgeApp` dropped the `{ stop }` handle that
  `initBridgeObservability` returns, so a worker stopped by SIGTERM / SIGINT never exported its open window: every
  restart of a bridge lost the calls of that window in its backend (76 provider-calls on the Reader chat on 2026-12-11,
  across five restarts). The handle is kept; the worker runs the plugin's `stop()`, then `server.stopObservability()`
  (at most 1 s), then exits. The plugin's bound is now `start:shutdownTimeoutMs` − 2 s (was − 1 s), so both fit inside
  the master's. Telemetry only.

### Tests

- [WSD4] the flush runs after the plugin's stop and before the exit; a hung flush is bounded and logged.

## [0.33.6] - 2026-12-11

### Security

- `dev-boiler` pinned to `v1.2.12`: js-yaml `^4.3.3` (4.3.2 and later fix the open js-yaml advisories; config files
  are parsed with it).

## [0.33.5] - 2026-12-10

### Fixed

- **CMC inbox: the lagged read runs on the bridge core's clock** (B-2026-12-10-3). Its window ended at the bridge's
  `now - lagS`, while the inbox events' `time` is stamped by the bridge's core; a bridge clock more than `lagS` ahead of
  its core moved the cursor (the idle advance included) past arrivals the core had not committed yet, and they were never
  handled. `toTime` is now the core's `now - lagS` (`pryv.Connection`'s `deltaTime`, the bridge's clock without it), and
  health's `inboxLagS` is measured on the same clock. Left, accepted as rare: a write that becomes visible more than
  `lagS` after its own stamp is still behind the cursor (a rescan with handled ids would cover it; see the bug entry).

### Tests

- [CMIK] a bridge clock 300 s ahead of its core: the idle cursor stays at the core's `now - lagS`, a later arrival is
  read once `lagS` old on the core's clock.

## [0.33.4] - 2026-12-10

### Fixed

- **CMC: `start()` without the express app, webhooks enabled, no longer leaves the module marked started.** It threw
  after setting `started`, so every later `start(app)` returned early and nothing ran. It now throws first.

### Tests

- [CMWK3] a start without the app refuses, then a start with it runs and dispatches.

## [0.33.3] - 2026-12-10

### Fixed

- **CMC: a stopped module no longer dispatches webhook deliveries, and a restart no longer mounts the route twice**
  (B-2026-12-10-1). `stop()` left `POST /cmc/hook/:hookId` mounted and dispatching `onChange`, and each `start(app)`
  mounted it again (the first one answered). Express cannot unmount a route, so it is now mounted once per app and asks
  its module whether it runs: stopped (or started since on another app), it answers **503** without a lookup or a
  dispatch, so the core tries again and the live module or the reconciliation poll catches up. A start on the same app
  makes it live again. `stop()` also waits for the webhook dispatches already running, as it waits for the loops.

### Tests

- [CMWK1] stopped: 503, no dispatch; start/stop/start on the same app: one route, one dispatch per delivery; started on
  another app: the first app's route stays shut. [CMWK2] `stop()` waits for a webhook dispatch running.

## [0.33.2] - 2026-12-10

### Fixed

- **CMC inbox: an arrival trashed while it waits on the retry list is dropped, not processed.** The retry re-reads each
  arrival by id with `events.getOne`, and the core answers a trashed event with the event (`trashed: true`), not
  `unknown-resource`: an accept or revoke notice trashed meanwhile was still handled. It now gets the same check as the
  fast read (gone, trashed, or not an accept or revoke on the inbox) and leaves the retry list, with a warning line.

### Tests

- The fake person account of the conversation tests answers `events.getOne` for a trashed event with the event
  (`trashed: true`), as the core does. [BCNV9] a trashed answer resolves to nothing in `answerOf` (hds-lib's
  `parseConversationItems` skips trashed events). [CMIE2] the retry drop.

## [0.33.1] - 2026-12-10

### Dependencies

- `dev-boiler` pinned to `v1.2.11`: log retention (`rotation.days`) is enforced by a sweep of the log folder at start
  and at each new day, whatever the audit file says. A change of the file log level no longer orphans the tracked files
  (the audit file was named after a hash of the options), and a torn audit write no longer leaves a process without
  retention.

### Tests

- The fake bridge core answers `events.getOne` for a trashed event with the event (`trashed: true`), as the core does,
  not `unknown-resource`. [CMIJ9] a trashed accept read by the fast read is left alone, and by the lagged read.
- Changelog: the three `### Security` headings of 0.32.0 merged into one.

## [0.33.0] - 2026-12-10

### Changed

- **With the inbox monitor on, an accept is handled within seconds, not `lagS` later.** The monitor woke at once, but
  the run it asked for read only the inbox up to now − `lagS` (120 s), so the accept waited `lagS` + `debounceMs` (demo,
  bridge-mira 1.20.0: inbox copy at 18:08:23, stored at 18:10:25). Each inbox event the monitor reports with an id is now
  read by id (one `events.getOne` batch) by the next run, after `debounceMs`, and handled at once (the fast read). The
  lagged cursor read is unchanged and stays the safety net (an event committed late, a change the monitor never saw):
  it skips what the fast read handled, listed in the inbox state's new `ahead` field (`{ id, time }`, dropped once the
  cursor is past it; at most 1000, the fast read waits while full). Fast and lagged reads never run at once (the
  module's loop guard), so one arrival is never handled twice at once. A fast read that cannot decide goes to the retry
  list as before; one that succeeds on retry before the lagged read reaches it is listed in `ahead` too.
- **The fast read takes only decisions on settled data.** An accept it would skip or refuse is left to the lagged read
  (`defer`: no alert, no revoke, no telemetry), and so is a revoke notice whose grant still answers:
  `processRevokeNotice` now returns `live` for it (final for the lagged read, as before), since the person's core
  delivers the notice before it deletes the grant. An event behind the cursor is left alone (the lagged read is past
  it: handled then, or, committed later than `lagS`, not at all, as before).
- Monitor off: unchanged (no fast read). One extra `events.getOne` batch per push run with new ids.
- Rolling back to 0.32.x within `lagS` of a fast-handled arrival handles it once more (0.32 ignores `ahead`): a refused
  accept would then be alerted twice. Forward, the state is read with or without `ahead`.

### Tests

- [CMIJ] the fast read, tick by tick: an accept handled at once, the lagged read skips it (no grant check, no second
  `cmc:accept`), then forgets it; a refused and a skipped accept deferred to the lagged read (one alert, one revoke);
  ids left alone (unknown, off the inbox, another type, behind the cursor, at the cursor already read); a fast retry
  that succeeds before the lagged read is not handled again; a revoke notice meeting a live grant is checked again by
  the lagged read; a late-committed event older than the fast read is picked by the lagged read; a failed fast read
  falls to the lagged read; `AHEAD_MAX`.
- [CMMI] with the monitor: an accept stored within the test's 1 s wait (lagS 0.3 s), not handled again by the lagged
  run; [CMMK] a fast and a lagged read of one arrival, either first: never two inbox reads at once, each arrival decided
  once; [CMMC] a change without an id still waits `lagS`.

### Dependencies

- `dev-boiler` pinned to `v1.2.10` (was the default branch, 1.2.7 in the lockfile): fixes the multi-process
  daily-rotation archive race, and no throw on stream errors.

## [0.32.0] - 2026-12-09

### Fixed

- **The inbox monitor (`cmc:inbox:monitor`) is woken by an accept.** It opened `@pryv/monitor`'s scoped subscription
  (`subscribe` + `notificationsChanged`) on `:_cmc:inbox`, and the core sends a scoped notification only for an event
  written through its API. An accept never is: the person's core posts it on the capability's responses stream
  (`:_cmc:_internal:responses:<capId>`, outside the scope), then the bridge's core writes the inbox copy itself
  (open-pryv.io `handleIncomingAccept`, `mall.events.create`, no notification), and the dispatch's stamps send only the
  coarse `eventsChanged`, which a connection holding a scope never receives. So the monitor said `connected` and an
  accept waited for the fallback poll (demo Reader, 2026-12-09: accepted at 16:49:55 UTC, run at 16:56:18). A revoke
  notice, an API write on the inbox, did wake it. The monitor now subscribes to nothing: it reads the inbox (from where
  its last read left off) on each coarse `eventsChanged` of the bridge account, the dispatch's `completed` stamp after the
  inbox copy included, and reports inbox events only. One inbox read (`events.get`, `modifiedSince`) per events change of
  the bridge account.
- **`connected` only once the monitor is live**: `open()` resolves after the inbox is read, the socket is open and the
  core has answered a call on it (the core sets a connection up after socket.io's `connect` and drops a call that comes
  before; the call is sent again every second, for at most 15 s), then reads what changed meanwhile. A reconnection is
  reported once the core answers again (then the inbox is read), or as `failed` when it does not. A failed `open()` leaves
  no socket open.
- **The monitor's first read starts on the core's clock**, not the bridge's: `modifiedSince` is shifted by the offset the
  connection keeps from `meta.serverTime` (one `access-info` read at opening), or set 60 s earlier when the answer has no
  `meta`. A bridge clock ahead of the core's left out the inbox events of the first seconds after an opening.

### Tests

- [CMP] the default monitor against a fake core notifying as open-pryv.io does (API writes: coarse signal to unscoped
  connections, scoped one to matching scopes; the core's own writes: none; dispatch stamps: coarse only): an accept wakes
  it once with the inbox copy, a revoke too, other writes are read and not reported; `@pryv/monitor`'s scoped subscription
  is not woken by the accept (the cause); `open()` waits for the core's answer and the first read, leaves nothing open
  when it fails; reconnection, transport given up, server close, `close()` during `open()`; a bridge clock 30 s ahead
  (the core's time, and the 60 s margin without `meta`).
- [LCMA] / [LCMR] (live, `CMC_LIVE=1`): the monitor is woken by the accept's inbox copy and by the revoke notice; the
  title says whether the scoped subscription was (demo, 2026-12-09: it was not).

### Security

- Dev dependencies: every glob below 14.0.6 (GHSA-c6wh-w8c3-cv3g, medium; glob 7 under source-licenser and c8 included) and every minimatch from 7 to 11.0.9 lifted by two range overrides; c8's test-exclude to 7.0.2 where it was 6 (it calls glob 7's callback API). Lockfile; nothing shipped changes.
- Dev dependencies: glob ≥ 14.0.6 and minimatch ≥ 11.0.10 (Dependabot glob GHSA medium, minimatch GHSA medium / low; overrides lift glob 10-13 and minimatch 9-10 where a dev tool still pins them). Lockfile; nothing shipped changes.
- `ws` ≥ 8.23.0 through an `engine.io-client` override (GHSA-37g9-w4hg-h9qr, high; hds-lib → @pryv/socket.io → engine.io-client pins `~8.21.0`, B-2026-12-03-2). Lockfile only; a browser bundle uses the native WebSocket, so nothing shipped changes.

## [0.31.0] - 2026-12-09

### Added

- **`apiEndpointHostAllowed(apiEndpoint, pattern)` and `apiEndpointHostPattern(configValue)`, exported** (B-2026-12-03-26
  item 6): the one apiEndpoint host check, until now copied in bridge-mira, bridge-tempdrop and the CMC module. Fails
  closed (no pattern, or not a string: false); canonical endpoints only (the host `pryv.Connection` calls, https or
  local http, no password, query or fragment, at most 1024 characters, an account root). The pattern is anchored at the
  end. The CMC module's `hostAllowed` now calls it, unchanged in behaviour. A bridge taking an apiEndpoint from a request
  should call it before storing or calling the endpoint.

### Tests

- [CMHA4] the exported pair: end anchoring, empty pattern, non-string endpoint.

### Changed

- **`partnerAuthToken: false` declares a bridge with no partner backend**: same effect as unset (partner routes not
  mounted, partner-only routes refuse every caller), logged once per worker at info instead of the
  `partnerAuthToken is NOT configured` warning, which keeps its meaning for a partner bridge that lost its token.
  bridge-mira prod logged that warning twice at every restart (no partner backend there).

## [0.30.0] - 2026-12-09

### Added

- **`cmc:reconcile:startS` (option `reconcile.startS`, default 10): a reconciliation soon after start** (B-2026-12-09-4).
  On the scheduler worker, the first reconciliation runs `startS` after `start()`, spread over 60 s (or 250 ms per
  relationship when that is longer, at most `intervalS`: never more than 4 polls a second) instead of the period, then
  every `intervalS` as before. With webhooks on (`intervalS` 900), a relationship's missing or
  inactive webhook and its first poll came 15 to 30 min after a restart; now within about a minute. Negative: no start
  pass (the old behaviour). Every bridge on the module gets it by default: one extra reconciliation per start.
- `cmc_webhook_moved` in `CMC_ERROR_CODES`.

### Fixed

- **CMC: a refused or broken connection to the core is "core unavailable" too**: `coreUnavailable` now matches undici's
  `TypeError: fetch failed` whose cause (nested, or an `AggregateError`'s) has a connection code (`ECONNREFUSED`,
  `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `ENOTFOUND`, `EHOSTUNREACH`, `ENETUNREACH`, `UND_ERR_CONNECT_TIMEOUT`,
  `UND_ERR_SOCKET`), or a superagent error with that code, so a core outage logs one short warning a minute
  (`connection refused`) instead of a `fetch failed` line per relationship and tick.
- `errorMessage()` (health fields) also takes the code from an `AggregateError` cause's first error: "fetch failed
  (ECONNREFUSED)" instead of a bare "fetch failed".
- **A webhook follows `publicBaseUrl`** (B-2026-12-09-5). Reconciliation compared only the stored webhook's existence and
  state, so after a change of public URL every hook kept calling the old host. It now compares the hook's URL with the
  configured one; on a mismatch it creates a new webhook, saves the record, then deletes the old one (the core lets
  `webhooks.update` change `state` and `scopes` only). A failed creation keeps the old one for the next poll.
- **No orphan webhook when the record save fails** (B-2026-12-09-6). A webhook created at accept or by reconciliation,
  whose relationship record then failed to save, stayed on her account with no record holding it (and reconciliation
  made one more on each try). The new webhook is now deleted (best effort, one warning if that fails too). At accept
  the relationship goes on (`onAccepted` runs, reconciliation makes the webhook); at reconciliation the poll throws and
  is retried.
- **Stray webhooks are swept before a creation.** A creation whose answer was lost, a failed delete or a save that threw
  after writing could still leave a webhook no record holds, and the core allows 10 per access, after which creation is
  refused for good. Before creating one, reconciliation lists the grant's webhooks (`webhooks.get`, the grant's own only)
  and deletes every one the record does not hold. A poll that creates nothing lists nothing. The module therefore owns
  every webhook of the data grant: a bridge must not create its own with it.

### Tests

- [CMWG] moved webhook (failed creation keeps the old one; then new URL, old deleted, left alone once right); [CMWH] a
  failed save after `webhooks.create` leaves no webhook, at accept and at reconciliation; [CMWI] start pass made the
  missing webhook and the first poll, none with `startS` negative; [CMWJ] strays swept before a creation only. The fake
  grant answers `webhooks.get` and `webhooks.delete`.

## [0.29.0] - 2026-12-09

### Added

- **`cmc:inbox:monitor` (option `inbox.monitor`, default off): the inbox on a change instead of every `intervalS`**
  (B-2026-12-09-1). On, the scheduler worker opens one `pryv.Monitor` with its socket.io update method (hds-lib's
  patched `pryv`, on a connection of its own to the bridge account) scoped to `:_cmc:inbox` and the accept and revoke
  types. A change runs the same `inboxTick`, once it is `lagS` old (the loop's read lag is kept) and after `debounceMs`
  (default 2000): a burst is one run, and a change during a run makes one more run after it, never two at once. The poll
  stays as a safety net, every `cmc:inbox:monitor:fallbackS` (default 600) while subscribed and every `intervalS` while
  not. A monitor that could not open, or whose transport gave up (or that the server closed), is opened again after
  `retryS` (default 30), doubling up to 600 s. One line on connect, disconnect, reconnect and each failed opening, never
  the endpoint; a core restart is the module's "core unavailable" wording. `stop()` closes it. Config: `cmc:inbox:monitor:
  true`, or `{ enabled: true, fallbackS, debounceMs, retryS }`; each field from the option, else the config, else the
  default. Every other bridge is unchanged.
- **`cmc:inbox-push`** in `CMC_METHOD_IDS`: a run the monitor asked for (`cmc:inbox-poll` stays the timer's), so a
  `cmc:*` latency condition covers both.
- `health().inboxMonitor`: `off`, `connected` or `disconnected`. While connected on a quiet inbox, `inboxLagS` reaches
  `lagS` + `fallbackS` between polls: a readiness check on `inboxLagS` must allow for it.
- Types `InboxMonitorOptions`, `InboxMonitorFactory` (option `inboxMonitorFactory`, for tests), `InboxMonitor`,
  `InboxMonitorHandlers`, `InboxMonitorScope`.

### Tests

- [CMMA-H]: off by default (no monitor, poll every `intervalS`); on, one monitor on the inbox, a change runs once, a burst
  is one run, a change is not run before it is `lagS` old, a change during a run is one more run after it (never two at
  once), the poll interval follows connect / disconnect / reconnect with one line each, reopening with a doubling wait
  reset once open, no token and no `SyntaxError` in the lines, `stop()` closes it, the option and config forms. A fake
  monitor is injected; the default one was checked offline only (an unreachable core rejects the opening).

## [0.28.0] - 2026-12-09

### Changed

- **A CMC reconciliation poll reads the relationship record once and checks the grant at most every
  `cmc:reconcile:grantCheckS`** (default 300 s, option `reconcile.grantCheckS`; B-2026-12-07-4). The tick's list hands each
  entry on, so `reconcileOne` reads no record before its dispatch, which reads it once, under the lease (the record
  `onChange` gets). The grant is checked on access-info when this worker never confirmed it live, when the record or its
  access changed (another generation, access id or endpoint), or when the last confirmation is `grantCheckS` old; `0`
  checks on every poll, as before. Per relationship and poll: 2 record reads and 1 access-info before, 1 record read
  (plus the tick's one list, shared) and 1 access-info every `grantCheckS` now. A Reader engine on demo at a 15 s
  interval with 14 relationships: about 116 bridge-account and 56 person-account requests a minute before, about 60 and
  3 now. A bridge whose interval is `grantCheckS` or longer (the default 900 s) still checks on every poll.
  - **Revocation detection bound:** unchanged for an inbox revoke notice (confirmed at once, read within
    `cmc:inbox:intervalS` + `cmc:inbox:lagS`), for `ensureLive`, `reportAccessError` and `firstConnectAllowed` (they
    always check) and for an access error the plugin reports. A revocation with none of these (an expiry, a lost
    notice) is now seen within `grantCheckS` + `cmc:reconcile:intervalS` (default 300 + 900 s; at a 15 s interval,
    315 s), against `cmc:reconcile:intervalS` before. A `poll` dispatch's grant was confirmed live within the last
    `grantCheckS`, not necessarily on that poll.
- **`cmc inbox: slow poll <ms> ms (state …, read …, persist …; <n> new)`** at info, only for a poll over 1 s
  (`SLOW_POLL_MS`): the time of each step (cursor read, inbox pages, retries, arrivals, cursor write), to tell a slow core
  call from time lost between calls (B-2026-12-08-2).

### Fixed

- **A core restarting is one short warning, never a JSON parse error per relationship** (B-2026-12-07-3). A reply that
  is no API answer (an HTML error page from the proxy, which lib-js reads as a `SyntaxError`; a 502, 503 or 504; the core's
  own `api-unavailable`) is "core unavailable" (`coreUnavailable`, the rule hds-reader-engine applies): the CMC loops
  (inbox, scope answers, reconciliation, a webhook dispatch, an inbox arrival) log
  `cmc: the core is unavailable (<why>), <what> put off to its next run` at most once a minute for the whole module, with
  the count of the others since the last line, and never the body. The work is retried as before (the loop's next run,
  the inbox retry list). A core restart had logged 11 `cmc reconcile <key>: SyntaxError … "<!DOCTYPE"` lines, 2 `cmc
  inbox` and 2 `cmc reconcile`.

### Tests

- [CMQA-F]: one record read per poll and the grant check skipped while unchanged, then due after `grantCheckS` (a
  revocation without notice torn down) or at once on a new record; `ensureLive` always checks; `grantCheckS: 0`;
  `coreUnavailable`; an HTML 502 page during reconciliation, an inbox arrival and the inbox loop: one short line, no
  `SyntaxError`, no body; the slow-poll line.

## [0.27.0] - 2026-12-07

### Changed

- **hds-lib 2.119.0** (`@pryv/cmc` 3.28.0, `@pryv/delegation` 3.24.0): `revocationMatches` matches an updated access
  (open-pryv.io rc.100).

### Fixed

- **CMC back-channel ids compared by base** (2026-12-07). open-pryv.io 2.0.0-rc.100 names an access updated by
  `accesses.update` or `consent/scope-update-cmc` `<base>:<serial>`, so the stored `relationshipId` and the id an arrival,
  an invite or a notice carries can differ for the same access. Compared by base (hds-lib `cmcDocuments.relationshipIdOf`;
  `sameAccess` / `accessBase` in `cmc/context.ts`): the accept's invite cross-check (no false `unknown_invite`), the
  re-accept test (the same relationship is swapped, never torn down with `onRevoked`), the refusal guard (a refused accept
  never revokes a live relationship named in another form), `byRelationshipId` (either form), and the revoke-notice match
  (the notice's ids and the record's reduced to their base before `cmc.revocationMatches`, whatever the @pryv/cmc version).

### Tests

- [CMAS1-4]: serial-bearing back-channel ids on the invite cross-check, the refusal guard, the re-accept and revoke notices.

## [0.26.0] - 2026-12-04

### Added

- **`errorDetail(err)`** (also `lib-bridge-js/error-detail`, a module with no dependency), with `safeMessage`, `messageIsSafe`,
  `errorId`, `topFrames`: one log line per error, its class, API or system code, HTTP status, first frames (`function (file:line)`,
  the path cut at `node_modules/` or the working directory, our own code's frames first), and its message only when its words
  are the runtime's or the platform's (a fetch, a JSON parse, a code fault in the runtime's phrasing, a system code, a pryv API
  error reduced to its method and error id, `HDSLibError`, `CmcRelationshipError`); `anyMessage` for a caller whose errors are
  its own. A message kept loses its values: V8's JSON excerpt (but the start of a markup page), URLs, quoted values, long runs
  with a digit, addresses, a host's labels before its last two (B-2026-12-04-1; Fable's review, provisional, D64).

### Changed

- **CMC log lines name the error** (`cmc reconcile`, `cmc dispatch`, `cmc inbox`, …): class, code, safe message and first
  frames, where they held the raw message alone. A hook's failure (`onChange`, `onAccepted`, `onRevoked`, `onScopeAnswer`) keeps
  the message only in the runtime's or the platform's words: it is the bridge's error, and may quote a partner's answer.
- **The scope health's `lastError`** (answered on the public health route) is the safe message.
- `errorMessage` keeps a cause's code only when it is a system code.

### Tests

- [CMVI]: one reconcile pass with a live relationship, one whose core answers an HTML page and one deleted (404
  `unknown-resource`): the live one is polled, the deleted one torn down, the HTML one kept (an HTML answer is no proof).

## [0.25.0] - 2026-12-04

### Security

- pryv 3.22.0: stricter apiEndpoint parsing (through hds-lib 2.116.0).

### Changed

- **hds-lib 2.116.0** (pryv 3.22.0, @pryv/cmc 3.26.0). `pryv.Connection` / `extractTokenAndAPIEndpoint` now throw
  `Invalid apiEndpoint: ambiguous URL` on an endpoint other parsers could read differently; the `cmc` canonical-form check
  (0.24.2) already refuses those.
- **`cmc` revokes stay a write**: @pryv/cmc 3.26.0's `revokeRelationship` waits for the trigger's outcome by default (up to 60 s);
  the bridge's revoke (`revoke()`, inside its lease) and the revoke of a refused accept pass `waitForCompletion: false`, as before.

## [0.24.3] - 2026-12-04

### Security

- **Logs name no user:** the access log writes the route's pattern, not the URL; a client error logs the keys of its `errorObject`, a server error its stack; onboarding and sync-status lines name a user by its hash (B-2026-12-03-24).

## [0.24.2] - 2026-12-03

### Security

- **`cmc`: a grant's `apiEndpoint` must be in canonical form**: the host checked is the host called, any other form is refused.

## [0.24.1] - 2026-12-03

### Changed

- **`cmc` log lines carry the network code of a failed fetch**, e.g. `fetch failed (EAI_AGAIN)` (B-2026-12-03-14). The
  scope health's `lastError`, which bridges answer on their public health route, is unchanged.

## [0.24.0] - 2026-12-03

### Added

- **`conversation.postServiceState`** (plan 128 Q2, data model 4.75.0): the alert `service-state`, what she can ask the contact in
  the relationship now. Checked by hds-lib (the fields of each state, `busy` refused); an `until` not later than now is refused here.

### Changed

- hds-lib 2.114.0 (from 2.96.0).

## [0.23.0] - 2026-12-02

### Fixed

- **A worker runs its plugin's `stop()` on SIGTERM / SIGINT** before it exits (B-2026-12-01-38). Workers used to exit at
  once on the signal the master forwards, so a plugin never released what it held outside the process: the Reader
  engine's account lease stayed held after `dokku ps:stop` and the next engine waited about 4 min for it to expire. The
  call is bounded by `start:shutdownTimeoutMs` less 1 s; a `stop()` that hangs or fails is logged and the worker
  exits 0. `PluginBridge.stop()` is the new hook (default: nothing). `[WSD1-3]`, `[WSDC1-2]` (real cluster worker).

### Security

- Dependencies: cross-spawn 7.1.2 (dev, Dependabot critical GHSA-ghv9-86vm-4v8m, B-2026-12-01-3). Lockfile only.

## [0.22.0] - 2026-12-01

### Added

- **`cmc:invite:profileEndpoint`** (option `invite.profileEndpoint`): the bridge account's profile share, sent on every
  invite as `requesterMeta.hdsProfile`, so the person's app shows the bridge account's profile name and picture (data
  model `APP-DESCRIPTION.md` § "The requester's profile", plan 147). Opt-in, on for every bridge HDS ships. The operator
  mints it once with hds-lib `appDescription.ensureProfileShare` and a personal token of the bridge account (a bridge
  token cannot create an access), and stores it in the Dokku env, never in git (README § "CMC configuration").
  Checked when the module starts: a malformed value logs one warning, never its value, and is ignored. `[CMIP1-3]`.

### Changed

- hds-lib 2.88.0 → 2.96.0 (`appDescription.profileEndpointOf`).

## [0.21.0] - 2026-12-01

### Added

- **`service:requesterDisplay`**: the bridge's own name (and optional purpose line and logo) on its onboarding access
  request, shown on the sign-in page as self-declared instead of the bare `appId` (open-pryv.io 2.0.0-rc.94; older
  cores ignore it). Optional; checked at start with the core's rules (`requesterDisplayProblems`,
  `checkedRequesterDisplay`): a malformed value would fail every onboarding with a 400, so it stops the bridge
  instead. A catalogued app's catalogue name still wins on the sign-in page. `[RQDP1-3]`.

## [0.20.5] - 2026-11-30

### Fixed

- **A grant whose account was deleted is gone** (`grantState`): the core answers access-info with HTTP 404
  `unknown-resource` when her account no longer exists (checked on demo, 2026-11-30), which was `unknown`, so the
  relationship was never torn down and a bridge kept scanning it (hds-reader-engine, plan 128 B-2026-11-30-20). Network
  failures and other errors stay `unknown`.

### Changed

- Lint toolchain: eslint 10 and neostandard 0.14.1 (dev only, no code change).

## [0.20.4] - 2026-11-30

### Added

- **`CmcConversation.postStatus` passes an optional `holdCode`** (data model 4.60.0, hds-lib `cmcConversation.HOLD_CODES`:
  `daily-limit`, `busy`, `paused`): why an `on-hold` waits, so the person's app can say more than "cannot read it right
  now" (plan 128, B-2026-11-30-12). hds-lib refuses it on any other status. Additive: a bridge that passes none writes
  what it wrote before. hds-lib 2.81.0 → 2.88.0 (its check knows the field). Test `[BCNV7]`, and a `[BCNV2]` refusal.

## [0.20.3] - 2026-11-27

### Changed

- **The `cmc:` block is gone from the lib's `config/default-config.yml`; the README documents the real defaults.**
  `initBoiler()` loads either the bridge's `config/` or the lib's, never both, so a bridge's own `default-config.yml`
  replaces the lib's file and the block never reached a bridge (`cmc:invite:displayName` read `undefined` on
  bridge-mira). The values in use were always the code defaults of `src/cmc/context.ts`, which equal the removed
  file values key for key (`enabled`, `appCode`, `invite.expiresInSeconds`, `invite.features`, `invite.displayName`,
  `inbox.intervalS`, `inbox.lagS`, `inbox.initialCursor`, `scope.pollIntervalS`, `reconcile.intervalS`, `leaseTtlMs`,
  `webhooks.enabled`, `webhooks.publicBaseUrl`). No behaviour change, for bridges or for the lib's own tests. New
  README section "CMC configuration": key, option, default and where each is set.

## [0.20.2] - 2026-11-27

### Added

- **`pryvService.init()` logs where the service info and the HDS model came from**, one info line at startup:
  `Service info <serviceInfoURL>, model <pack URL> (<model version>)`. The pack URL and version are read from the model
  hds-lib actually loaded, not re-derived. A local log line, not telemetry; it names no apiEndpoint or token. Test
  `[PSI1]` asserts it.

## [0.20.1] - 2026-11-27

### Fixed

- **The HDS model is loaded from `service:serviceInfoURL`** (B-2026-11-27-14). `pryvService.init()` built its
  `HDSService` from the configured URL, but hds-lib's `initHDSModel()` builds its own from hds-lib's default service
  info URL (production, `https://reg.api.datasafe.dev/service/info`), so the model and converter packs came from
  production whatever platform the bridge was configured for. `init()` now calls hds-lib's
  `settings.setServiceInfoURL()` first. Test `[PSI1]` (runs `init()` in a child process with `fetch` stubbed).
- The test helper (`lib-bridge-js/test`, `init()`) runs `pryvService.init()` before anything loads the model, instead
  of calling `initHDSModel()` first.

### For a consumer taking 0.20.1

- A bridge that calls `initHDSModel()` itself before `createBridgeApp()` / `initPryvService()` still loads it from
  the default URL: call `initPryvService()` first. A bridge with its own direct hds-lib copy has its own settings
  singleton and is not covered by this fix.

## [0.20.0] - 2026-11-27

### Added

- **`createInvite({ accessType })`**: `'shared'` or `'app'`, passed to the invite request (`@pryv/cmc`). `'app'` makes
  the access minted on accept delegable, as a CMC group's member accesses need. Not given: the core's default
  (`'shared'`), as before. Test `[CMIT]`.
- **`createInvite({ uploader: true })`** (plan 144): the requested permissions are followed by hds-lib's
  `cmcDocuments.newUploaderOffer()` permissions, the `shared` share child at `read` then the `received` one at
  `contribute` (read first: hds-lib before 2.65.0 takes the first share id it reads as the `shared` child), and the
  result carries `uploader: { received, shared }`. New ids on every call. The requested permissions must name no
  `share-…` id and not `document-shares` (`CmcRelationshipError` `uploader-share-named`). `uploader` does not set
  `accessType`: a group also passes `accessType: 'app'`. Tests `[CMIU]`, `[CMIV]` (the `formSpec` path), `[CMIS]`.

### Changed

- **`scope.replace` and `scope.requestDataSet` keep the `share-…` children granted now** (`keepShareStreams`), unless
  the new set names them: a scope update replaces the whole grant, so an uploader lost its `received` and `shared`
  children. Both now read access-info before sending, as `widen` does, and refuse a grant that is not live
  (`grant-gone`, `grant-unknown`) without sending. Test `[CMPS]`.
- **hds-lib 2.59.0 → 2.81.0** (pryv 3.20.0, `@pryv/cmc` 3.24.0 through it). No change in this library's API.

### For a consumer taking 0.20.0

- **Re-pin a direct hds-lib dependency to 2.81.0 in the same change**, else the bridge loads two hds-lib copies, each
  with its own model singleton (`initHDSModel` loads one, the other stays empty): bridge-mira pins 2.57.0,
  datasets-service 2.54.2, hds-support-service 2.51.2. A direct `pryv` pin is a second pryv copy: bridge-athenahealth
  pins 3.18.0 (hds-lib brings 3.20.0).
- hds-lib behaviour changes since 2.59.0 a bridge can see: 2.64.0 regional locales (`fr-CH` reads `fr`; an invite or
  alert sends `pt-BR` as `pt`); 2.65.0 `shareStreamsOf` (a share child at `contribute` is the received one) and
  `cleanupDocumentShares` (keeps where a document is filed and the other contacts' share ids); 2.77.0 the
  cervical-fluid converter reads `pack-v2.json`; 2.79.0 `researchInvitePermissions` also asks `:system:email`; 2.81.0
  `shareDocument` throws `open-document` or `not-received`.

## [0.19.1] - 2026-11-27

### Changed

- **A CMC dispatch saves `lastDispatchAt` at most every 10 min** (`DISPATCH_SAVE_EVERY_S`, `src/cmc/webhook.ts`). The
  save rewrites the relationship's credential event (`streams.create`, `events.get`, `events.update`); with a 15 s
  reconcile it ran on every pass and was an idle bridge's only write (HDS Reader on demo: about one `events.update`
  per relationship every 15 s, B-2026-11-24-14). An older saved value only moves `onChange`'s `modifiedSince`
  earlier, so the read window is a superset. Test `[CMWF]`.

## [0.19.0] - 2026-11-26

### Changed

- **On SIGTERM / SIGINT the cluster master waits for its workers before exiting** (`src/lib/stopWorkers.ts`). It
  forwards the signal as before, then waits up to `start:shutdownTimeoutMs` (default 8000, also the code default) for
  every worker to exit and SIGKILLs those still running. It used to exit at once, and as the container's PID 1 it took
  every worker down with it, whatever the orchestrator's stop timeout. A worker that does nothing on the signal still
  exits at once; one that handles it (stops taking jobs, finishes the one running, then exits) now gets the time. Keep
  the timeout below the orchestrator's stop timeout (Docker: 10 s by default). Tests `[STW1-3]`, and a real-cluster
  smoke (graceful worker done at 600 ms, stuck one killed at the 1.5 s bound).

## [0.18.2] - 2026-11-26

### Fixed

- **The CMC module no longer writes the person's username in log lines or error messages.** A relationship is named by
  `logKey(userKey)`, a 12-hex hash (`sha256('log|' + key)`, the HDS Reader engine's), instead of its key, whose default
  `counterpartySlug` is `<username>--<host>`: the info lines of a stored or ended relationship and about 15 warnings
  (accept, status, scope, context, revoke, webhook, reconcile), and the `CmcRelationshipError` messages. To find a known
  key's lines, hash it. Tests `[CLK1]`, `[CLK2]` (the second fails on any new log call or error in `src/cmc` that
  interpolates a raw `userKey`).

## [0.18.1] - 2026-11-21

### Fixed

- **An invite bound to a person no longer names her as its sender.** `createInvite({ expectedUsername })` wrote the
  expected username as the invite's `displayName` (and so its title), so the invited person read "Invitation from
  <her own username>" (seen on demo, plan 128 H3). The display name and title are now the bridge's own: config
  `cmc:invite:displayName` (option `invite.displayName`), default the app code. The binding is unchanged: it is
  `requesterMeta.hdsExpectedUsername`, which accept reads first; `displayName` still binds only a legacy invite
  without that marker. Tests `[CMIA]`, `[CMIN]`; the live suite asserts it too.

## [0.18.0] - 2026-11-21

### Added

- **`rel.conversation`, the standard conversation, the contact's side** (data-model 4.22.0
  `documentation/CONVERSATION.md`, plan 128 P1): `postStatus`, `postNotice`, `proposeValues` (idempotent per
  `candidateId`, one `proposed-values` alert per batch), `ask` (+ its `question` alert), `read` (a document's items
  settled), `answerAlerts` + `answerOf` (her answers, resolved only on her `sent` child), `cleanupDocument` and
  `deleteOwnAlerts` (R10), `streams`. Bound to the relationship's data grant and the bridge's collectors stream,
  over hds-lib `cmcConversation`, which checks every item and alert before it is written. Also
  `bindConversation` for use outside the CMC module. Tests `[BCNV1]`..`[BCNV5]`, with a round trip against the
  person's side of hds-lib.

### Changed

- hds-lib 2.59.0 (`cmcConversation`).

## [0.17.2] - 2026-11-20

### Fixed

- **`refusalId` reads pryv 3.19's `accessInfo()` rejection** (B-2026-11-19-39): its `innerObject` is the call's
  error itself (`{ id, message }`), so an `invalid-access-token` there read as "could not tell". Today's callers go
  through `api()` and were not affected. Test `[GRS4]`.
- **Live CMC suite deletes its throwaway accounts** (B-2026-11-19-14): the bridge account and the three people are
  deleted in `after` through self-service account deletion on their home core; any left over is named in a warning.
  Checked on demo: 6 passing, the accounts no longer resolve.

### Security

- **Dependabot alerts on main closed** (B-2026-11-19-20): `npm audit fix` moves body-parser to 1.20.9, qs to 6.16.2
  and serialize-javascript to 7.1.4; overrides move mocha's minimatch 10 to 11 and its glob 13 to 14 (dev only).
  `npm audit`: 0 vulnerabilities.

## [0.17.1] - 2026-11-19

### Fixed

- **CMC inbox cursor on a quiet inbox** (plan 129): a tick that reads nothing new now moves the cursor to `toTime`
  and persists it, on the first tick when none is stored, then at most once per `EMPTY_ADVANCE_S` (1 h). Before, a
  quiet inbox never wrote a cursor, so every restart fell back to `inbox.initialCursor` and an accept made during an
  outage longer than that window was still missed until the first arrival; and once an arrival existed the cursor
  stayed on it, so `health().inboxLagS` grew without bound.
- The cursor event is rewritten only when its state changed. Before, the arrivals at the cursor, read back on every
  tick, rewrote an unchanged event every 30 s.

## [0.17.0] - 2026-11-19

### Added

- **CMC relationship module** (plan 129): `createCmcRelationships({ hooks, ... })`, started from
  `PluginBridge.init`, runs the collector side of CMC relationships for a bridge: invites (expected username checked
  at accept), accept arrivals read from `:_cmc:inbox` by a persisted cursor with a retry list, identity taken from
  the grant's access-info and the invite cross-checked by its server-stamped back-channel (never the accept's `from`
  or `inviteEventId`), wrong-person / foreign-host / unknown-invite accepts refused (alert, then revoke), revocation
  confirmed by access-info before teardown, scope updates as full sets with one open request per relationship, a
  scoped webhook per relationship plus reconciliation, owned leases per relationship, connector status and system
  alerts. Hooks: `onAccepted`, `onChange`, `onScopeAnswer`, `onRevoked` (required). Config block `cmc:`
  (`enabled: false` by default). The record rides on the credential event as `clientData.hdsCmc`; no data-model
  change. Fixes, for bridges that adopt it, B-2026-11-18-11 to -14. See README § "CMC relationships".
- **Primitives** used by the module, exported: `cacheLock` / `cacheRenew` / `cacheUnlock` (leases with an owner
  token), `getCredentialEvent`, `deleteCredentialFromBridgeAccount` and a `clientData` option on
  `addCredentialToBridgeAccount`, `grantState` / `refusalId`, `getCmcStreamId` / `isValidCmcUserKey`, a `streamId`
  option on `SyncStateStore`, `bridgeTelemetry` with the closed sets `CMC_METHOD_IDS` / `CMC_ERROR_CODES`, and
  `PluginBridge.observabilityMethods` / `observabilityErrors` for a plugin's own telemetry ids. `{main}-cmc` is
  created with the base streams when `cmc:enabled`.
- Live tests against a real core (`tests/cmcLive.test.ts`, `CMC_LIVE=1`, demo only).

### Changed

- **hds-lib 2.57.0** (from 2.40.0).

### Fixed

- **`setStatus` read the error of the wrong call** (`resultFromBC[1]` of a one-call batch), so a failing status
  lookup went unreported.

## [0.16.2] - 2026-11-05

### Fixed

- **Other 4xx count as `BAD_REQUEST`** (B-2026-11-05-9). A 4xx without its own code (405, 413, 415, 422…) was
  labelled `UPSTREAM_ERROR`, so a malformed client request looked like a dependency failure in `hds.errors`.
  `UPSTREAM_ERROR` now means only 502/503/504.

## [0.16.1] - 2026-11-05

### Fixed

- **`hds.errors` codes for 429 and 502/503/504** (B-2026-11-02-7). The telemetry middleware labelled a 429 as
  `UPSTREAM_ERROR` and a 502, 503 or 504 as `INTERNAL_ERROR`, so a rate limit looked like an upstream failure and a
  Pryv core or partner outage looked like a bridge bug. A 429 now counts as the new code `RATE_LIMITED`, and
  502/503/504 as `UPSTREAM_ERROR`; 500 and every other 5xx stay `INTERNAL_ERROR`. `hds.calls` is unchanged (still
  `status_class` `4xx` / `5xx`), so the 5xx error-rate alert is unaffected; only `hds.errors` queries faceted by `code`
  read differently.

## [0.16.0] - 2026-11-04

### Changed

- **hds-lib 2.40.0** (from 2.16.2), so `pryv` 3.18.0 and `@pryv/cmc` 3.23.0. Since pryv 3.18.0
  `Connection#accessInfo()` rejects a refused token instead of resolving `{ error }` (pryv/lib-js#80).
  `bridgeAccount.init` now catches it and fails with `Internal Error: Bridge connection failed — invalid apiEndpoint`
  (host and core error id only, never the apiEndpoint, which embeds the token). Before, a refused bridge token
  reported the missing `manage` permission.

## [0.15.0] - 2026-11-02

### Added

- **`createCrashLoopMonitor` and `CRASH_LOOP_DEFAULTS` are exported from the package index**, for standalone
  services that run their own cluster primary (`startCluster` is bound to `createBridgeApp` and a bridge account).
  `hds-support-service` (plan 117) imported them from `dist/src/lib/crashLoopMonitor.js`, which would break silently
  on any internal move.

## [0.14.0] - 2026-10-14

### Changed

- **The partner onboarding routes are mounted only on a bridge with a partner backend** (B-2026-10-14-6).
  `/user/*` (onboard, finalize, status, list of apiEndpoints) and `/account/errors` were mounted on every bridge,
  and `onboardInit` ran at every boot, although only a bridge configured with `partnerAuthToken` can use them
  (today chartneo). Without the token every partner-only route already refused all callers, but the anonymous
  `GET /user/onboard/finalize/:id` stayed reachable (the B-2026-09-24-1 SSRF site). Now, with no `partnerAuthToken`,
  none of them is mounted (404) and `onboardInit` is skipped; with it, nothing changes. Prod nginx logs (2026-09-30 to
  2026-10-14) show no caller other than our own fix verification. New `mountPartnerRoutes` (`server.ts`) and
  `isPartnerConfigured` (`checkAuth.ts`). Tests `[PRMA]`, `[PRMB]`.
  **Upgrading a bridge that serves a partner:** keep `partnerAuthToken` set. Bridges without one (mira, tempdrop) lose
  nothing they use; their `newUserAssociated` override is only reachable through finalize.

### Removed

- `/static/onboardPatientByCareGiver.html` and `onboardPatientByCaregiverDispatch.html`. They were never served by a
  built bridge (`src/static` is not copied to `dist/`), nothing linked to them, and the form posted to
  `/user/onboard` without the partner token or the fields the route expects.

### Fixed

- **`tools/createBridgeAccountUser` runs again** (now `.ts`). The `.js` version was CommonJS in an ES module package
  and required a file that no longer exists, so it died at its first line; it also asked for the access with
  `defaultName`, which open-pryv.io refuses since 2.0.0-rc.50. It now creates the bridge stream, then the app access
  with plain permissions; `--config-dir <bridge>/config` takes the bridge's appId, platform and main stream, and
  `--cmc` adds `manage` on `:_cmc:inbox` and `:_cmc:apps` for bridges that receive CMC grants. Credentials from
  `BRIDGE_USER` / `BRIDGE_PASS` / `BRIDGE_EMAIL` or prompts; an existing access is kept unless `BRIDGE_REPLACE=y`.
  Checked against demo (new account, then reuse).

## [0.13.1] - 2026-10-14

### Changed

- **Client errors (4xx) are logged at `warn`, without the stack** (B-2026-10-14-17). `expressErrorHandler` logged every
  error at `error` with the full error object, so an expired connect link, a bad parameter or an anonymous probe wrote
  an error-level block in every bridge's log, burying real failures and able to trip conditions that count
  error-level lines. A 4xx now logs its message with `{ statusCode, errorObject }` at `warn`; a 5xx, and an error
  without a status (answered 501), stay at `error` with the error itself. The response is unchanged. Tests `[ERLA]`,
  `[ERLB]`.

## [0.13.0] - 2026-10-14

### Added

- **`cacheTake(key)`: read and remove a cache entry in one step** (B-2026-10-14-8), also as `PluginBridge.cacheTake`.
  Of several concurrent callers for the same key, across workers, exactly one gets the value and the others get
  `undefined`. Use it for single-use entries such as an OAuth `state`: a `cacheGet` followed by `cacheDel` let two
  callbacks carrying the same `state` both read the session before either deleted it. memored has no atomic take, so
  in cluster mode the primary hands out a per-key lock (released after the take, expiring after 30 s if its worker
  dies) and only the holder reads and removes the value. It needs `initCacheMaster()` in the primary, which
  `startCluster` already calls.

### Fixed

- **`cacheSet(key, value, ttlMs)` honours `ttlMs` outside cluster mode** (B-2026-10-14-7). The local map stored the
  value with no expiry, so a single-process bridge never expired its entries (bridge-tempdrop's 10-minute `state`
  stayed valid until restart) and the map grew without bound. Entries now expire on read and a background sweep
  (every 60 s, unref'd) purges them. A `ttlMs` of 0 still means "never expires", as memored treats it.

## [0.12.1] - 2026-10-08

### Changed

- **hds-lib 2.15.1** (pryv 3.17.0, `@pryv/cmc` 3.19.0). The pryv 3.17.0 change is browser sign-in cookies only; the
  hds-lib 2.14.x fixes are in `appTemplates` (`CollectorRequest`, `Application`), which this library does not use.
  117 tests pass unchanged.

## [0.12.0] - 2026-10-05

### Added

- **`server:corsOrigins`: a CORS origin allow-list** (B-2026-09-24-3). `createBridgeApp` used a bare `cors()`, so
  every bridge answered `Access-Control-Allow-Origin: *` and any web page could script calls against it and read the
  responses. Set the key per environment (`server__corsOrigins`, a JSON array of exact https origins: the webapp,
  account app and doctor-dashboard hosts) and only those origins get an allow header. `"*"` opens it explicitly.
  **Unset keeps the old open behaviour** and logs a warning at boot, so upgrading does not cut the HDS apps off a
  bridge whose environment does not list them yet. Server-to-server partner calls send no `Origin` and are not
  affected. A bridge's own `config/default-config.yml` replaces the lib's (they are not merged), so the default
  lives in code, not in config.

### Changed

- **`partnerAuthToken is NOT configured` is logged at warn, not error** (B-2026-10-05-1). The lib mounts partner
  routes on every bridge, and bridges without a partner backend (mira, tempdrop) leave the token unset by design,
  so the error line on every worker boot was noise that could trip log-based alerts. The fail-closed behaviour is
  unchanged.

### Fixed

- **`npm test` runs without a `localConfig.yml`.** The test scripts passed `-- --config localConfig.yml`, which
  mocha took for its own rc file: it aborted with `ERR_MOCHA_UNPARSABLE_FILE` when the file was absent, and parsed
  the bridge config as mocha options when present. `tests/setupConfig.ts` now hands the file to dev-boiler through
  the `config` environment key (`./localConfig.yml` when present, or `config=<path> npm test`). The scripts also drop
  `--test-reporter=spec` (a Node flag, which makes mocha re-spawn with `--no-config` and so drop the config), and the
  setup file fails loudly if that happens again. CI no longer seeds a placeholder `localConfig.yml`.

### Security

- **Dependabot alerts cleared; `npm audit` reports 0.** `moment` 2.31.0 (GHSA-4p3w-j4w9-5jqw, via dev-boiler's
  `winston-daily-rotate-file`) and `brace-expansion` 1.1.21 / 2.1.7 / 5.0.12 (GHSA-q2hr-2g5m-vwhr and two earlier
  DoS advisories) in the lockfile. Dev-only: **mocha 10 → 12**, which drops `chokidar` 3 and with it `braces`
  (GHSA-vfj7-8cjw-p6xm has no patched `braces`), and moves past the `diff` 7 of mocha 11. The lockfile is what this
  repo's CI installs; a consuming bridge resolves these from its own lockfile.

## [0.11.3] - 2026-10-05

### Changed

- **hds-lib 2.10.0** (pryv 3.15.0, `@pryv/cmc` 3.17.1). One runtime change from lib-js 3.15.0: `PryvError.innerObject`
  / `.response` are no longer enumerable; `connectorStatus` reads them by name, so nothing here changes.

## [0.11.2] - 2026-10-02

### Fixed

- **A transient failure fetching service info or the HDS model no longer kills every worker at boot.**
  `pryvService.init` made a single attempt, so a restart of prod bridge-mira on 2026-10-02 crash-looped all
  workers on `fetch failed` for about 3 minutes (502s) until a re-fork found the fetch working. It now retries
  up to 6 times with doubling backoff (about 31 s), logging each retry, before failing as before
  (`B-2026-10-02-3`). Tests `[BFR1]`, `[BFR2]`.

## [0.11.1] - 2026-10-02

- Connector status times are stored as whole Unix seconds (`connectedAt` came from a Pryv event time with a fraction).

### Fixed

- **Connector status: a revoked or expired user grant is a "grant unusable" case**, not a failure
  logged on every run. When the core refuses a whole request (`invalid-access-token`, an expired
  access's `forbidden`, …) it sends no per-call results, and lib-js throws "API call result is not an
  Array" (seen on demo bridge-mira 1.10.0, 2026-10-02, for users whose Mira credential had also died).
  `publishConnectorStatus` / `readConnectorStatus` / `recordConnectorOutcome` now turn that into a
  `ConnectorStatusApiError` with the core's error id and `topLevel: true` (both lib-js error shapes:
  3.14's PryvError `innerObject` and 3.13's JSON message), and `isConnectorStatusAccessError` covers
  `invalid-access-token`, `denied-stream-access` and a whole-request `unknown-resource` as well. A
  network failure is still rethrown as is.

## [0.11.0] - 2026-10-02

### Added

- **Connector status in the user's account** (`sync-status/connector-v1`, data-model 3.13.0). New
  module `connectorStatus`: `publishConnectorStatus(userConnection, leafStreamId, content)` updates the
  leaf's single event in place, else creates it; `readConnectorStatus`; `recordConnectorOutcome`
  (one read, then write) and the pure `nextConnectorStatus(previous, outcome)` for
  `connected` / `success` / `reauth` / `failure` / `disconnected`. `connectedAt`, `lastSuccessAt` and
  `syncedUntil` carry forward, `lastRunAt` is set on every run, a fresh connect resets `connectedAt`
  and drops `lastError`, and a replayed connect (not newer than `connectedAt`) writes nothing. Times
  are Unix seconds; an invalid `lastError.code` is dropped rather than written. API errors throw
  `ConnectorStatusApiError`; `isConnectorStatusAccessError` spots an access without the leaf. Extra
  events left on the leaf by a create race between cluster workers are trashed on the next write
  (one event per leaf; the most recent is kept).
- **Return-URL allow-list helpers** for sending the user back after a partner OAuth:
  `isAllowedReturnUrl(url, allowedOrigins)` (exact origin, https only, no userinfo; empty list refuses
  everything), `normalizeAllowedOrigins` (array, JSON string or comma list) and `buildRedirectUrl`
  (sets query params through the URL API).

### Fixed

- **Scheduler role survives worker respawns.** Bridges elected their periodic-job worker by
  `cluster.worker.id === 1`, and Node never reuses a worker id, so once worker 1 died no worker ran
  the daily sync until the app restarted. The cluster master now marks exactly one fork with
  `HDS_BRIDGE_SCHEDULER=1` (all others get `0`, explicitly) and hands the role to the replacement
  when that worker exits. Workers call the new `isSchedulerWorker()` (true in an unclustered
  process); `createSchedulerRole` is the pure controller behind it.

### Changed

- hds-lib 2.8.0 (pryv 3.14.2)

## [0.10.4] - 2026-10-01

### Fixed

- 0.10.3's 400 was caught by `finalize`'s error path, which then called the partner webhook (also
  `OVERRIDE_ME` on those bridges) and answered **501 "Failed contacting partner backend"**. The error now
  carries `noErrorRedirect` and `finalize` passes it through as is: **400** with the real message, no
  webhook. Seen live on demo and prod `bridge-mira` 1.9.3, 2026-10-01.

## [0.10.3] - 2026-10-01

### Fixed

- **`/user/onboard/finalize` no longer redirects to the `OVERRIDE_ME` placeholder.** Bridges that onboard
  through CMC never configure `partnerURLs.defaultRedirectOnError` and ship the placeholder, so a failed
  finalize sent the user to `…/user/onboard/finalize/OVERRIDE_ME?message=…`, a dead page (demo and prod,
  `B-2026-09-29-6`). Without an absolute http(s) URL the route now answers **400** with the same message;
  a configured URL still gets the redirect. Tests `[OER1]`, `[OER2]`.

### Changed

- Lockfile: hds-lib 2.6.5 (`@pryv/cmc` 3.17.0 (popup-mode `requestAccept` / `requestScopeUpdate` ignore messages that do not come from their popup; optional `expectedOrigin`; `dataGrantApiEndpoint` dropped from the accept-result types)). Not a release; consumers tracking `main` pick it up on their
  next lock refresh.

## [0.10.2] - 2026-09-29

### Security

- **`GET /user/onboard/finalize/:partnerUserId` no longer fetches an unmatched `prYvpoll`.** The route
  is anonymous (the user's browser reaches it on redirect) and fetched the query-string URL before
  checking it against a pending onboarding request, so anyone could make a bridge request a URL of
  their choice (blind SSRF). The URL is now matched against the poll URL the platform returned for a
  pending request first, and fetched only on a match. A bogus `prYvpoll` now redirects with
  `No matching pending request` instead of `Failed finalizing onboarding.` (2026-09-23 audit, M2.)
- **`expressErrorHandler` sends `errorObject` only on 4xx.** On a 5xx it serialized whatever internal
  object the throwing code had attached (the default status is 501, so any error without one
  qualified). It is still logged server-side. (M3.)

## [0.10.1] - 2026-09-29

### Fixed

- `SyncStateStore` migration with duplicate legacy events. The old per-bridge stores could race
  into two legacy events for one user with identical times (found on prod bridge-mira: one live,
  one stale). Pryv's order for equal times is undefined, so migration could copy the stale one
  and leave the live one behind. It now reads every legacy event for the user, migrates the most
  recently modified, and deletes them all.

## [0.10.0] - 2026-09-29

### Changed

- **One sync-state event per user, updated in place** (plan 101 T7). New `SyncStateStore`
  (exported with `SYNC_STATUS_TYPE`) keeps a single `sync-status/bridge` event in the user's
  bridge-account stream: merge-patch, update by id, create (with the per-user stream) when
  absent, and an optional `legacyType` read as a fallback and migrated on the next write. It is
  the store bridge-mira and bridge-tempdrop each carried as private `bridge/<key>-sync-state`
  code, now shared.
- `logSyncStatus` merges into that event instead of **appending a new event on every call**
  (the account grew without bound). It returns `{ type, content }` with the merged content.
- `GET /user/:id/status` reads the same event, so it reports the bridges' state instead of an
  always-empty `lastSync`. `lastSync` comes from `content.lastSyncedAt` (ms, converted to
  seconds; `null` means never synced) when the key is present, else the event time, which
  `logSyncStatus` now stamps on every call.

### Added

- `GET /status` includes `commit` and `image` when the process runs from a CI-built image
  (`SOURCE_COMMIT` / `IMAGE_VERSION`, plan 102), so deploy tooling can compare commits.

## [0.9.2] - 2026-09-23

### Fixed

- **SECURITY: partner auth failed open — an anonymous request authenticated as the partner.**
  `checkIfPartner` compared `req.headers.authorization === partnerAuthToken` directly. When
  `partnerAuthToken` was not configured, `config.get()` returned `undefined`, and an
  unauthenticated request's `authorization` header is `undefined` too — so `undefined ===
  undefined` marked every ANONYMOUS caller as the partner. **Sending no credentials
  authenticated you; sending wrong ones did not.**

  This was live: neither deployed bridge had `partnerAuthToken` configured. Confirmed against
  production on 2026-09-23 — no `Authorization` header returned **200**, a bogus header returned
  401. It exposed every partner-only route, not just the one fixed in 0.9.1:
  `POST /user/onboard/`, `GET /user/:id/status`, **`POST /user/:id/status` (activate/deactivate
  any user)**, `GET /user/list/apiEndPoints`, and `GET /account/errors/`.

  This is the root cause; 0.9.1's missing `assertFromPartner` was a second, independent hole in
  the same route. 0.9.1 alone did not close the exposure.

  The comparison now lives in a pure, exported `matchesPartnerToken(header, token)` requiring
  **both** sides to be non-empty strings, and `init()` normalizes an absent or empty token to
  `null` and logs an error — loudly, because the consequence is otherwise invisible: with no
  token, every partner route correctly rejects everyone, which is the safe direction but will
  look like a bug to whoever needs those routes.

  Extracting the predicate was necessary to test it honestly: `config/test-config.yml` defines
  `partnerAuthToken`, so no config-driven test can reach the `undefined` state that caused this.
  A first attempt at a middleware-level test passed against the vulnerable code — it left the
  token at its `null` initial value, and `undefined === null` is false, so it never reproduced
  the bug. Verified by reverting: `[CKAN]` and `[CKAE]` fail without the fix, 37 pass with it.

  **Consumers must `npm update lib-bridge-js` and redeploy.**


## [0.9.1] - 2026-09-23

### Fixed

- **SECURITY: `GET /user/list/apiEndPoints` was unauthenticated.** The route was missing the
  `errors.assertFromPartner(req)` call its four sibling routes in `src/routes/userRoute.ts` all
  carry, so any caller able to reach a bridge could read it. The response streams every
  `credentials/pryv-api-endpoint` event on the bridge account, and a Pryv apiEndpoint embeds its
  auth token, so the exposure was every onboarded user's credentials rather than only metadata.

  `checkAuth.checkIfPartner` is app-level middleware that only *sets* `req.isPartner`; enforcing
  it is each route's own job, which is why one route missing the assertion was silently open. The
  router is mounted unconditionally at `/user` in `src/server.ts`, so this was live on every
  bridge built on this package.

  **No consumer in the workspace calls the route** (grep across `apps/`, `bridges/`, `libs/`,
  `services/`, `infra/`, `_local/`), so the change to 401 breaks nothing; the exposure was purely
  incidental.

  New `tests/userRouteAuth.test.ts` mounts the router on a bare Express app with the same
  middleware chain rather than going through `getApp()`. That is deliberate: `getApp()`
  initializes the bridge account against a live `bridgeApiEndPoint`, so the whole integration
  suite skips on a machine without one — and a security regression must not be invisible there.
  Verified by reverting the fix: `[USAN]` and `[USAB]` fail without it, all 31 pass with it.

  **Consumers must `npm update lib-bridge-js` and redeploy** to pick this up — they pin by SHA.

## [0.9.0] - 2026-09-18

### Changed

- **`hds-lib` 1.3.4 to 2.5.0.** The dependency is declared as a floating git URL, so the
  committed lockfile was the only thing pinning it, and it had been frozen on a 1.3.4 SHA while
  hds-lib moved a full major version ahead. Every consumer of this package inherited that pin, so
  the four bridges and datasets-service were all resolving a 1.x hds-lib (and with it a stale
  `@pryv/*` 3.10.0 tree) long after the apps had moved to 2.x. The bump also brings `pryv` to
  3.12.0 and `@pryv/cmc` to 3.16.1 here.

  **The 2.0.0 breaking change does not reach this package.** It narrowed
  `HDSItemDef.eventTemplate()` to refuse guessing which declared variation the caller meant;
  lib-bridge-js has no `eventTemplate` call site. The four symbols it does import from hds-lib
  (`pryv`, `initHDSModel`, `getHDSModel`, `HDSService`) are all still exported unchanged at 2.5.0.

  Gate: `tsc --noEmit` clean, `eslint` clean, 26 passing / 12 pending, identical to the 1.3.4
  baseline. The resolved SHA is `e87afd31`, the tip of hds-lib-js `main`.

  **Consumers are not affected until they update.** They pin this package by SHA, so the four
  bridges and datasets-service keep their current tree until each runs `npm update lib-bridge-js`
  with its own test pass.


## [0.8.7] - 2026-09-11

### Fixed

- **Onboarding handed the user a `redirectUserURL` of `undefined` against open-pryv.io 2.x.**
  `POST /reg/access` was slimmed in the v2 refactor to the calling-app surface
  (`status`, `key`, `authUrl`, `poll`, `poll_rate_ms`); the field carrying the sign-in URL is
  now `authUrl`, and the request echo the response used to carry (`code`, `returnURL`,
  `requestedPermissions`, `requestingAppId`, `clientData`) is gone. `onboard.ts` still read
  `responseBody.url`, so every onboarding start returned `redirectUserURL: undefined` and the
  partner backend had nowhere to send the user. Only `url` was affected: the other field the
  flow depends on, `poll`, is unchanged in v2.

### Changed

- **Dependency advisories cleared by a lockfile refresh** (`npm audit fix`, no `--force`):
  13 down to 3. `package.json` is untouched. What remains is dev-only (`mocha` and, through it,
  `serialize-javascript`, both needing the `mocha@12` semver-major) plus `qs`, which
  `express@4.22.1` pins to exactly `6.14.2` while the advisories only clear at `6.16.0` —
  npm reports it in-range but cannot lift it, so it needs an `overrides` entry or express 5.

### Tests

- Brought the integration suite onto the v2 reg API: values the bridge sent are asserted from
  config rather than from the response echo, the access-state update sends `apiEndpoint`
  (it had been `apiEndPoint`, which the pre-v2 server tolerated), and event assertions read
  `streamIds` rather than the deprecated singular `streamId`. 38 passing, previously 34 with
  4 failing.


## [0.8.6] - 2026-09-07

### Changed

- **`backloop.dev` now installs from GitHub instead of npm** (2026-09-07). The service stopped
  being public on 2026-09-04: a certificate authority must revoke any certificate whose private
  key is published, and both did. The two packages also moved into repositories of their own, so
  both are now pinned by tag.

  ```
  backloop.dev             git+https://github.com/perki/backloop.dev-node.git#v5.1.0
  vite-plugin-backloop.dev git+https://github.com/perki/backloop.dev-vite.git#v2.2.0
  ```

  5.1.0 rather than 5.0.0 is deliberate. 5.0.0 fails to start when no secret is configured;
  5.1.0 falls back to a shared self-signed certificate, so local development still works without
  one. That certificate installs once per machine from <https://backloop.dev/public/>, and
  Firefox will not accept it because it ignores the system trust store. To use your own
  certificate instead, point `BACKLOOP_DEV_CERT` and `BACKLOOP_DEV_KEY` at the PEM files.

  **One-time step in every existing checkout.** npm does not replace a package that moved from
  the registry to a git URL: it leaves the old directory on disk while `npm ls` and
  `package-lock.json` both report the new version, so the old code keeps loading.

  ```sh
  rm -rf node_modules/backloop.dev node_modules/vite-plugin-backloop.dev && npm install
  ```


## [0.8.5] - 2026-08-28

### Fixed
- `addCredentialToBridgeAccount` is now genuinely idempotent, as its docstring already
  claimed. It was an unconditional `events.create`, so every repeat call appended another
  `credentials/pryv-api-endpoint` event. Callers depend on repeat calls: the CMC inbox
  watcher re-processes recent accepts after each restart and runs independently in every
  cluster worker.

  On prod 2026-08-28 one accept produced a new credential event every 30s per worker — 10
  duplicates within minutes, growing without bound (~5,700/day per connected user). Nothing
  broke visibly because reads use `limit: 1` and take the newest; the account simply grew
  forever. This is also the most likely origin of the duplicate records previously noticed
  on the old prod bridge account.

  It now reuses an existing credential event and updates it in place, re-asserting the
  active-users stream so a previously deactivated user is reactivated rather than
  duplicated, and creates only when none exists.

## [0.8.4] - 2026-08-28

### Fixed
- Telemetry no longer drops the requests that FAILED. `observabilityTiming` named a call
  `${req.method} ${req.baseUrl}${route.path}` inside `res.on('finish')`. That is correct for
  a request that completed normally, but when a handler calls `next(err)` Express unwinds
  the router to reach the app-level error handler and restores `req.baseUrl` to `''` on the
  way out — and `finish` fires after that. So an errored request on a mounted router was
  named `GET /authReturn/` rather than `GET /mira/authReturn/`, matched nothing in the
  collected method list, and was refused as `unknown_method`.

  The failure mode was the worst possible one for observability: successful mounted
  requests were recorded, failed ones were silently discarded, so `hds.calls` could never
  show an error rate for any mounted route — precisely the signal alerting needs. Found on
  prod 2026-08-28 (`observability drop [unknown_method]: GET /authReturn/`) while
  investigating why bridge-mira reported no metrics.

  The mount prefix is now recovered from `req.originalUrl`, which Express never rewrites:
  when `baseUrl` is empty and the original path has more segments than the route pattern,
  the extra leading segments are the mount. Segment counting (not string matching) keeps it
  correct for patterns containing params, whose concrete values differ from the pattern
  text. `baseUrl` is still preferred whenever it survived.

## [0.8.3] - 2026-08-28

### Fixed
- `ensureBaseStreams()` no longer kills a worker when several cluster workers race to
  create the same base streams. Every worker runs `init()`, so on a bridge account whose
  base streams don't exist yet they all issue the same three `streams.create` calls at
  once. The losers of that race are not guaranteed to get `item-already-exists`: the
  server may surface the storage-level unique-constraint violation as `unexpected-error`
  instead, which the old error-id filter passed straight through to `serviceError` —
  crashing the worker with `Failed creating base streams`.

  Observed on production 2026-08-28 when `bridge-mira` was repointed at a freshly created
  account: one worker died with `duplicate key value violates unique constraint
  "streams_pkey"` (statusCode 501, `id: 'unexpected-error'`). With
  `start.exitOnCrashLoop: true` a persistent version of this takes the whole app down.

  The fix stops classifying by error id and verifies the end state instead: if the base
  streams all exist once the batch returns, that is success regardless of how they got
  there, and only a genuinely missing stream is an error. This stays correct whether or
  not the server-side error mapping is fixed upstream.

## [0.8.2] - 2026-08-18

### Fixed
- `userExists()` no longer asks the registry's `check_username`, which is answered from
  the **serving core's local** user index and therefore reports users hosted on another
  core as non-existent. On a multi-core platform whose registry hostname round-robins
  across cores, the old implementation returned a different answer depending on which
  core replied. It now delegates to `pryv.Service.userExists()`, i.e.
  `POST {register}/{username}/server`, which resolves through the platform-wide store and
  is correct on every core.
  No caller in the HDS workspace uses this export today, so this is a latent trap in the
  library's public API rather than an observed failure — but it would have misfired the
  moment a bridge relied on it. Upstream: https://github.com/pryv/open-pryv.io/issues/122

## [0.8.1] - 2026-07-30

### Added
- **Export the observability primitives** `observabilityTiming`, `initBridgeObservability`
  and the `ObsHolder` type from the public API (plan 88). Standalone Express services that
  don't boot through `createBridgeApp` (e.g. `datasets-service`, `bridge-athenahealth`) can
  now install the same fence-4-compliant timing middleware + OTLP emitter instead of copying
  the route-pattern allow-list logic — keeping a single audited implementation of what leaves
  the process.

## [0.8.0] - 2026-07-29

### Changed
- **Replaced the New Relic APM agent with `hds-observability-js`** (plan 88). `createBridgeApp`
  installs an early `observabilityTiming` middleware and, after routes are mounted, builds an
  OTLP emitter from the registered route **patterns** (never concrete paths — fence 4), exporting
  `hds.calls` / `hds.call.duration` to the host collector. No vendor SDK runs in the process;
  a no-op unless `HDS_OTEL_ENDPOINT` / `observability:endpoint` is set. New Relic removed from
  `start.ts` (crash-loops now covered by the collector's container-uptime alert condition).

## [0.7.1] - 2026-07-21

### Fixed
- **Exposed-URL config now accepts both `baseURL` and `baseUrl`.** The lib read
  `baseURL` (capital) for the `Api is exposed on` log line and the onboarding
  `returnURL`, but bridge consumers (e.g. bridge-mira, which uses the same value
  for its OAuth `redirect_uri`) configure `baseUrl` (lowercase) — so the lib saw
  `undefined` (logged `Api is exposed on: undefined`, and would have built a
  malformed onboard `returnURL`). Both read sites now fall back
  `baseURL ?? baseUrl`, and the log states when neither is set. No API change.

## [0.7.0] - 2026-07-20

### Added
- **Cluster crash-loop detection, backoff & escalation.** The cluster master no longer
  respawns crashing workers unconditionally (which could hide an infinite crash-loop for
  hours while emitting no monitoring signal). It now:
  - detects a crash-loop (default: 5 crashes within 30s),
  - fires **one** New Relic `noticeError` per incident (via an optional `require('newrelic')`
    behind a try/catch — non-monitored deploys are unaffected),
  - reforks with exponential backoff (1→2→4→8→16s, capped at 30s) instead of immediately,
    resetting once a worker survives 60s,
  - and, when `start:exitOnCrashLoop: true` (opt-in, **default false**), exits the master
    with code 1 after the loop persists 5 min so the orchestrator marks the app down.

  Graceful worker exits (`exitedAfterDisconnect`) and SIGTERM/SIGINT are excluded, so the
  master doesn't fight an intentional stop/restart. Detection logic lives in a pure,
  unit-tested `src/lib/crashLoopMonitor.ts`. No API changes; healthy-bridge behaviour is
  unchanged.

## [0.6.3] - 2026-07-16

### Fixed
- **Re-pinned `hds-lib` to 1.3.1**, which unbreaks `model.itemsDefs` against the live
  data-model pack ([site-agents#3](https://github.com/healthdatasafe/site-agents/issues/3)).
  hds-lib's `streamId:eventType` index rejected the deprecated rename-aliases that
  data-model 2.0.0 publishes, so every `itemsDefs` access threw. Bridges reading the model
  (`bridge-mira`, `bridge-chartneo`) inherited the break **through this lockfile**: npm
  honours a git dependency's own `package-lock.json` when running its `prepare`, so the old
  hds-lib was baked in no matter what the consuming bridge did. Bumping here is what
  actually releases the fix downstream. No API changes.

## [0.6.2] - 2026-06-19

### Changed
- Dependency refresh: re-pinned `hds-lib` to 1.2.1, carrying the pryv ecosystem bump to 3.7.1 (matches the open-pryv.io 2.0.0-rc.4 prod cores — Plan 78). No API changes.

## [0.6.1] - 2026-05-04

### Fixed — `bridgeAccount.init()` permission check robust against extra Pryv permissions

Bridges entered a crash loop after the dev Pryv (`demo.datasafe.dev`) started returning `:_system:account` (level `none`) as the first entry in `accessInfo().permissions`, pushing the real `{ streamId: 'bridge', level: 'manage' }` entry to index 1. The previous check looked at `permissions[0]` only and also read `settings.mainStreamId` before it had been assigned (so the comparison was effectively against `null`, and the error message read `… on stream null`).

- `src/lib/bridgeAccount.ts`: assign `settings.mainStreamId` (and derived stream IDs) **before** the access check, then verify by searching the full `permissions` array for an entry matching `mainStreamId` with `level === 'manage'` instead of relying on index `0`.

No API change. Bumps patch.

## [0.6.0] - 2026-04-28

### Added — `ensureAppStreamsTree` helper (Plan 25 / Plan 45 Phase 9)

Public helper for bridges to provision their `{appId}-app/` subtree on a user account in one call, replacing per-bridge boilerplate.

```ts
import { ensureAppStreamsTree } from 'lib-bridge-js';

const { appStreamId, subStreamIds } = await ensureAppStreamsTree(hdsConnection, {
  appId: 'bridge-mira',
  baseName: 'Mira App',
  parentId: 'bridge-mira',                          // optional: child of an existing base stream
  subStreams: [
    { suffix: 'notes', name: 'Notes' },             // → bridge-mira-app-notes
    { suffix: 'chat',  name: 'Chat',                // → bridge-mira-app-chat
      clientData: { hdsCustomField: { /* ... */ } } // optional clientData per substream
    }
  ]
});
```

- Idempotent — tolerates `item-already-exists` on `streams.create`.
- Returns `{ appStreamId: '${appId}-app', subStreamIds: { suffix: fullId, ... } }` so callers can attach `clientData.appStreamId` on the bridge access (via `appTemplates.ensureBridgeAccess`) and post events to specific substreams.
- Validates `appId` and substream `suffix` are non-empty strings.
- 9 tests in `tests/appStreams.test.ts` covering root-only / parentId / baseName / substreams / clientData passthrough / idempotency / hard-error rejection / input validation.

Closes Plan 25's final import to Plan 45 Phase 9. `bridge-mira` will be the first consumer (separate commit there).

## [0.5.0] - 2026-03-19

### Changed
- Updated hds-lib dependency to 0.2.0 (converter engine support)

## [0.4.0] - 2026-03-11

### Changed
- Removed `dist/` from git (rebuilt by `prepare` on install)
- Added re-exports for bridge consumers (pryv, Router, ShortUniqueId, initHDSModel, getHDSModel)
- Exported `getLogger` for plugin use

### Added
- Shared cluster cache abstraction (memored)
- `/status` route returning name, version, uptime from package.json
- Build step with separate test export
- `exports` field for ESM resolution

### Changed
- Upgraded to Node 24
- Removed legacy auto-run from `start.ts`
- Replaced boiler (github fork) with `@pryv/boiler@^1.2.6` from npm
- Renamed from bridge-hds to lib-bridge-js

## [0.3.0] - 2026-02-13

### Changed
- Migrated to TypeScript with ESM
- Fixed TypeScript migration issues
- Aligned linting configuration
- Added backloop.dev support

## [0.2.0] - 2025-12-11

### Changed
- Updated HDSLib dependency
- Updated to new `getModel` syntax
- Removed superagent, using HDSService directly

## [0.1.0] - 2025-08-02

### Added
- Account connection access for plugins
- Conversion system for data transformation

### Changed
- Removed direct pryv package, relying on embedded pryv in hds-lib

## [0.0.2] - 2025-06-03

### Added
- Plugin version tracking
- `userApiEndpoints` accessor
- Status warning support
- User existence check during onboarding

## [0.0.1] - 2025-03-25

### Added
- Initial release
- Generic partner bridge framework for HDS
- Plugin-based architecture with OO design
- User onboarding flow with partner authentication
- Webhook support for real-time data sync
- Stream structure and permission configuration
- Bridge access creation and management
- Data sample routes for testing
- Test suite with local server capture
- Comprehensive documentation with flow diagrams
