# Code ownership

## Browser storage

`public/storage/index.js` assembles the browser stores. Callers use the owner of
their data instead of writing arbitrary values through a global storage wrapper.

| Owner | Contents | Retention and failure behavior |
| --- | --- | --- |
| `preferences.js` | Small profile settings and navigation choices | Synchronous localStorage with an in-memory fallback; failure cannot block navigation. |
| `display-state.js` | Reasoning measurements and activity expansion preferences | IndexedDB, scoped by profile and thread. Four thread scopes are cached in memory. Expansion preferences keep the latest 1,000 entries per profile; measurements remain until their thread is deleted. |
| `conversation/submission-journal.js` | Inputs not yet confirmed in native history | Retained until confirmation or explicit discard. Editing awaits a committed recovery copy before reverting. |
| `database.js` | IndexedDB transactions | Writes resolve on transaction completion. Bounded open/transaction waits fail without claiming persistence. |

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
