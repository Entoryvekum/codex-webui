# Code ownership

## Browser storage

`public/storage/index.js` assembles the browser stores. Callers use the owner of
their data instead of writing arbitrary values through a global storage wrapper.

| Owner                                | Contents                                                  | Retention and failure behavior                                                                                                                                                                        |
| ------------------------------------ | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preferences.js`                     | Small profile settings and navigation choices             | Synchronous localStorage with an in-memory fallback; failure cannot block navigation.                                                                                                                 |
| `display-state.js`                   | Reasoning measurements and activity expansion preferences | IndexedDB, scoped by profile and thread. Four thread scopes are cached in memory. Expansion preferences keep the latest 1,000 entries per profile; measurements remain until their thread is deleted. |
| `conversation/submission-journal.js` | Inputs not yet confirmed in native history                | Retained until confirmation or explicit discard. Editing awaits a committed recovery copy before reverting.                                                                                           |
| `database.js`                        | IndexedDB transactions                                    | Writes resolve on transaction completion. Bounded open/transaction waits fail without claiming persistence.                                                                                           |

Legacy display values migrate in batches. A committed, exact copy is required
before removing each unchanged localStorage value. Existing IndexedDB values are
never overwritten by migration, and conflicts preserve both copies. Recovery
inputs, settings and unrelated origin data are excluded from this migration.

Display preload is fenced against newer writes. Per-thread deletion retires the
scope before removing it, so a pending write cannot restore deleted data. The
fallback for browsers without IndexedDB preserves existing values and limits new
display storage to 256 KiB. It never evicts unconfirmed inputs or old measurements
to satisfy that limit.

## Conversation protocol adapters

`live-session-service.js` owns file offsets, reader cursors and turn lifecycle.
It selects one item adapter from the rollout header:

- `rollout/native-items.js` converts persisted native items to browser wire
  items. Native IDs, first-record order and timestamps are retained.
- `rollout/legacy-items.js` reconstructs display items only for older,
  nonpaginated logs. Model wrapper calls never enter the native adapter.
- `rollout/values.js` contains stateless value conversion shared by the readers.

The browser's `conversation/events.js` converts wire notifications and snapshots
into store events. `conversation/store.js` alone owns identity reconciliation
and timeline order; `conversation/view.js` owns node placement. Neither the
renderer nor the browser entrypoint parses raw rollout events.

## Conversation mutations

`public/conversation/actions.js` owns resume, start/steer/queue delivery, queue
reconciliation, interrupt, fork and the edit transaction. Input ownership is
checked before mutation; the bridge remains authoritative. Retry rules live
here: a definite missing runtime can trigger one metadata-only resume, while
unknown delivery never triggers a resend.

The edit phases are saving, resuming when necessary, reverting, applying the
branch and sending replacement input. A committed recovery copy precedes the
destructive request. Acknowledged revert and replacement delivery are tracked
separately. Navigation detaches subsequent UI effects without cancelling remote
work, and errors after revert retain recovery. UI handlers supply draft/editor
effects and navigation; they do not duplicate the mutation or retry rules.

Queue generations and in-flight starts belong to the same action owner. Reset
invalidates local effects and permits the new conversation to reconcile without
cancelling a request already sent to the old conversation.

## Browser transport and presentation

`public/bridge.js` owns WebSocket/SSE connections, RPC correlation, fallback,
connection readiness and pending-request rejection. Losing WebSocket delivery
rejects requests with an unknown outcome; it never replays mutations over SSE.
`app.js` connects transport and application effects to the visible controls.

`public/style.css` is an ordered entrypoint for seven stylesheet modules under
`public/styles`. The order preserves existing cascade refinements: foundations,
chrome, timeline, layout, composer, utilities, then sidebar/settings. Only exact
earlier duplicate top-level rules were removed. Further visual changes belong
in separate commits with their own layout verification.

Run `bun run format` or `bun run format:check` for the refactored source modules.
The formatter scope excludes generated bundles, local configuration and private
diagnostic artifacts. Offline unit tests include storage migration, native/legacy
timeline contracts, edit recovery and transport delivery failures.

`public/panel-resize.js` owns desktop sidebar sizing and profile-scoped width
preferences. Separators support pointer capture, keyboard adjustments and a
double-click reset. Viewport limits temporarily clamp the layout without
overwriting the saved widths; mobile drawers and overlay panels keep their CSS sizing.

## Continuing in another profile

`profile-transfer-service.ts` coordinates native full-history forks between the
configured profiles. `GET /api/profiles` returns names and provider IDs only;
`POST /api/thread/copy-profile` shares the regular browser authentication boundary.
The browser cannot supply a native provider override or a rollout path.

The source provider, idle status, external ownership and queue are checked before
target initialization and again immediately before forking. A shared copy guard
blocks WebUI mutations during the operation. The last settled turn bounds the
native snapshot without transferring history through the browser. Native fork
assigns a new thread ID, preserves the model ID and defers automatic goal continuation.
The source and its subagents remain in their original provider. WebUI never directly
rewrites persisted history or database rows, and no model turn is started.
An external CLI may retain ownership if its activity is verified idle; the copy
never resumes or takes ownership of that source.

Recent operation IDs deduplicate copies in memory for the current server process. Unknown
delivery is never retried automatically. After a lost response the dialog offers
the target profile so users can inspect it before starting a new operation.
`bun run test:profile-transfer-native` exercises both directions with temporary
histories, shell-only turns and a local provider tripwire that must receive zero requests.
