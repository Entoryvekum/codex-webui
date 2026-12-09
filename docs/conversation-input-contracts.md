# Conversation input contracts

All identities are scoped to the selected runtime and thread. A profile is a
runtime selection, while provider visibility remains enforced by the server.

| Source | Identity and ordering | Coverage / authority |
| --- | --- | --- |
| `thread/turns/list` | Descending pages; each turn's items are native order | `full` describes that read, not a delete command; `notLoaded` has no item authority. A response is fenced by context and the local revision at request start. |
| `host/thread/live` | Rollout order; native user IDs/client IDs when available | Partial current turn. Assistant rollout IDs may differ from native IDs. No global text or ID-prefix matching. |
| `turn/started`, `turn/completed` | Native turn ID; lifecycle order | Empty items preserve earlier facts. Terminal status is monotonic within a branch generation. |
| `item/*` notifications | Native item ID, turn ID, in-stream causal order | Item snapshots merge known fields. Unidentified deltas are appended once per delivered event; equal text does not identify duplicate events. |
| Local submission | Stable client-generated ID sent to Codex | Retained immediately. `clientId` binds a confirmed user item to this entity. |
| `turn/start`, `turn/steer` result | Returned native turn / expected turn for steering | Acceptance can arrive before RPC completion; a late response cannot undo acceptance. Acknowledgment does not prove the user item has reached native history. |
| Browser input recovery | Profile, thread and stable client message ID; separate storage keys per submission | Preserve unconfirmed input across refresh/navigation. Only a populated native history user item clears it automatically. Restore without sending, reverting or fabricating history; reconnect to a known turn only when native data identifies it again. |
| `thread/queue/add`, `thread/queue/list` | Queue submission ID and client message ID; server list order | Queued does not mean accepted. Disappearance alone is unknown, not deletion or delivery. |
| Successful revert / navigation | New local context generation | Invalidates pending reads and effects even for the same thread ID. Does not cancel remote work. |
| Message edit | Thread, turn and native user item ID | Native revert removes the entire turn and everything after it. Only its opening user item is editable; later inputs are disabled even after interruption/completion. Check again before submitting and after a resume. The bridge requires `beforeUserMessageId`, checks idle metadata and the first persisted item through a one-item `thread/items/list` read, then strips the extra identity before calling native `thread/revert`. Missing/stale identities fail without reverting or sending replacement input. |
| Transport error | No reliable negative acknowledgment | Keep content awaiting confirmation. Only explicit rejection permits a failed state; never automatically resend unknown submissions. |

The server has no universal revision number. Local revisions fence reads started
before notifications; they are not fabricated server sequence numbers. Reconnect
reads re-establish a snapshot baseline while revision fences preserve newer
notifications received during the read. Unidentified text deltas do not have an
exactly-once delivery guarantee and must not be deduplicated by equal content.

Tests use synthetic fixtures and an injected clock/RPC scheduler. Keep HTTP and
native runtime integration tests outside the default offline suite.

Streaming deltas update the store and cached item projections synchronously.
Existing message/tool/reasoning nodes paint their latest value once per animation
frame, without projecting all history or revisiting earlier activities. New
items, history reads and lifecycle changes reconcile immediately and include any
buffered text. Navigation/revert cancels pending paints; a stale frame cannot
update the next context. DOM batching never delays protocol ingestion or input
acknowledgments.

Collapsed activity outputs retain their latest source item without constructing
hidden output DOM. Expanding paints it; collapsing the row/group releases its
subtree. Reconciliation and reset dispose removed activities and animations,
invalidate pending animation loads, and evict detached groups and node aliases.

Live polling carries an in-memory reader-generation/turn/revision cursor. After
the initial baseline, it returns only changed/new items, with their ordinals in
the complete source sequence for identity reconciliation. Empty changes do not
redraw history. A missing/stale cursor, new turn, replaced/truncated file, reader
eviction or service restart returns a new complete baseline. Cursors are local
to a browser context and provider-checked on the bridge; no additional logs or
database records are written. Server readers retain at most 16 visited logs,
and metadata restoration never clones the active turn's full output.

Paginated rollouts expose the native timeline through `event_msg.item_completed`.
Their live reader preserves those item IDs and first-record order, including
empty reasoning, file changes, compaction and interjections. Raw `response_item`
model calls are not additional timeline items: a wrapper can execute multiple
native commands or patches whose IDs differ. The legacy raw-event reader remains
for older, nonpaginated logs. Deploying this reader fix requires reopening the
page to discard synthetic items accumulated by the previous reader.

For an unloaded app-server, a synthetic interrupted turn without completion
details may describe a CLI that is still running elsewhere. The bridge corrects
only the matching active rollout turn when a live Codex writer owns that log
and execution evidence belongs to the current owner. Recorded completion,
loaded runtime status, older turns, stale logs and unknown ownership retain
their original authority. Opening a conversation uses reads, without resuming
or taking ownership of the CLI session.

Thread metadata and turn pages carry `inputStatus: { threadId, locked }`.
For an unloaded runtime, a live writer locks input even when the CLI is idle;
confirmed absence unlocks it, while unknown ownership cannot clear a known
lock. The composer preserves its draft, disables input/submission controls,
and remains separate from readable/streaming history. Ownership updates are
fenced by conversation generation and request order. Input mutations also
refresh the ownership check on the bridge before resume, revert, queue writes,
start, steer or interrupt; they never acquire an external writer's session.

Editing first persists the replacement input in the browser recovery journal,
without the retiring turn's ID; storage failure blocks revert. After the native
revert acknowledgement, its input ownership is applied before replacement
submission. The same client input ID survives reset and submission, so slow or
failed retained-history reads cannot silently block or duplicate the edit.
Uncertain outcomes keep the recovery copy and never resend it on refresh.

The journal keeps existing localStorage copies and falls back to IndexedDB when
localStorage writes fail. Opening a thread preloads only that profile/thread's
fallback copies before restoring the journal. An edit awaits the IndexedDB
transaction's commit, not just a successful `put`, before calling revert.
Per-input operations serialize writes and removals, so an earlier asynchronous
write cannot resurrect a discarded or confirmed input. Confirmation and explicit
discard remove both copies; unconfirmed text and unrelated site data are never
evicted to make room. Quota and denied-storage errors have separate messages.

Browser storage has three owners under `public/storage`: synchronous small
preferences; persistent display measurements with a bounded in-memory thread
cache and expansion LRU; and the independent unconfirmed-input journal. Display
data migrates to its own IndexedDB database on startup in bounded transactions.
Only byte-identical, committed copies permit removal of an unchanged legacy key.
Migration failure or a conflicting copy retains the original. Deleting a thread
retires its display scope before serialized cleanup, preventing stale writes
from resurrecting it. Reasoning measurements remain persistent; only disposable
expansion preferences expire, and unsupported databases have a bounded fallback.

An open message editor reflects changes in ownership and turn activity. A
blocked edit keeps its draft and shows the reason beside the Send button;
becoming editable again enables submission without reopening the editor.
Pending submissions show progress, and failures retain a visible error until
the user changes the draft or retries. Background history reads do not erase
the error. These indicators never bypass edit validation or retry a request.

Side-agent cards use current thread activity, not historical spawn/interact or
collaboration-tool completion as execution status. While the side-task panel is
selected, parent reconciliation refreshes child activity at most every 2.5s in
batches of 200. Unlisted children are resolved by provider-checked metadata-only
reads. Notifications supersede older polls; parent changes discard pending
results and unavailable activity is shown as unknown. Cards are native links,
so modified clicks open another tab without navigating the parent conversation.
