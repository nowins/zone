# Queue occurrence: narrow implementation and acceptance contract

Status: research/acceptance preparation, not a product migration. Based on formal ab3e5ab and the independent identity candidate 0d9e5b2/a16fee7 review. Formal implementation waits for C's stable Track ID candidate. Existing source integrity, explicit queue intent, listen settlement and SmartDJ behaviors are non-regression requirements.

## Verified old result on ab3e5ab

Run from this worktree with existing dependencies: node --max-old-space-size=512 tests/queueOccurrenceStudy.mjs

Exit 1 is expected on the old product. Script bundles the real NowPlayingQueue component and usePlaybackControls hook, clicks actual rendered buttons in JSDOM, and uses an in-process host boundary fixture (not real Windows audio). It also executes exact current production SQLite queue/state/history DDL and position-only UPDATE against independent synthetic records.

| Case | Actual old result | Required |
|---|---|---|
| Select first/third ABAC row | both rows 0 and 2 marked current; identical payload | exactly one selected entry, distinct row identity |
| Click A2, Next | B | C |
| Click A2, Previous with adaptive threshold disabled | A remains | B |
| A1 A2 B, Next twice | A cannot move to independent A2; next remains A | A2, then B |
| ABAC append D | ABACD | existing pass, preserve |
| Late A1 checkpoint 73s, A2 saved 1.25s | actual update changes=1, A2 becomes 73s | changes=0, A2 stays 1.25s |
| Same durable ABCD/C/shuffle | two valid different orders CBDA and CABD; stored only flag | exactly saved occurrence permutation |
| Queue row context queue move/remove | no menu actions today | capability inventory, not a regression nor required in first migration |

Raw evidence .tmp/queue-occurrence/old-red.json and old-red.log. Nine failed behavior assertions, one passing regression and one separately classified inventory. Prior actual native runtime audit 7d5e904 (.tmp/qa/music-audit-7d5e904/native.log) independently observed duplicate Next B/A/B and changed shuffle order after cold restart with identical durable queue/Track ID. Latest ordinary queue intent13/13 verified; do not count it as unresolved.

## Minimum model, not another playback system

TrackId = C's stable recording/asset ID, continues to identify catalog, source authorization, history, likes, playlists, radio ranking, tags, artwork, Listen and aggregate stats. QueueEntryId uniquely distinguishes each occurrence in one durable queue, allocated only at insertion/materialization and preserved through move, shuffle, scan, restart. Existing ephemeral source key/ListenId is distinct from both.

One existing queue state:
- base ordered entries [{entryId, trackId}];
- nullable real shuffle permutation over all entry IDs, including temporarily unavailable rows;
- nullable currentEntryId plus existing activeTrackId/position bookmark for unbound legacy/unavailable cases;
- playable projection from C's actual available catalog, not another durable queue. Traversal skips unavailable; no physical deletion or recording reassignment. Reenable returns the same position and entry.

Maintain existing ordinary library Add/Next track-level duplicate prevention and no-op notices. If Add/Next addresses an already repeated track, choose and move the same particular occurrence in both base and actual orders, using a deterministic policy (the nearest appropriate upcoming occurrence, or first existing occurrence if none ahead; test precise choice). Do not independently match the first Track ID in each order. Ordinary actions do not create duplicates solely because IDs now exist. Current required scope is existing occurrence selection and traversal, not new move/remove UI. Future row-specific move/remove can reuse the same entry IDs without a schema change.

### Existing code ownership / implementation chunks

1. Tauri-independent existing policies: Rust zone_playback/src/session.rs Queue holds validated unique entries + optional permutation and available projection. Advance/Repeat use current occurrence, never first Track match. Step::Move identifies entry; controller maps to TrackId for guarded media load. Adjacent A1→A2 is a real transition/new Listen, not RepeatOne Restart of A1. Preserve adaptive previous (>3 sec restart), RepeatOff boundary, RepeatAll wrap and native shuffle rules. TS src/utils/playback.ts compatibility applies the same test vectors, not a new third state machine.
2. Extend existing Program, Update, Attachment, Background and Checkpoint with occurrence cursor/structure. Controller serial lock owns native cursor and source selection; Configure changes structure/availability, does not pick first equal Track ID. Native Next/Previous/EOF use occurrence order; Background upcoming/available derive entry first and then TrackId for metadata/preflight. Listen/source key remains ephemeral, and a new same-Track occurrence settles old actual consumed time and opens a new Listen exactly once. Preserve a16 relocation semantics when the SAME entry has a verified location move; compatibility active source key includes entry identity or explicit restart boundary so cross-entry same-Track callbacks cannot be mistaken. Native uses its actual checked file handle.
3. App/usePlaybackControls owns one queue entry array and active entry cursor; optional Track-ID list only a derived read-only projection for catalog/radio consumers. ID generation on source construction/insert, never render. If legacy empty queue currently projects full library, materialize durable entries on a real source/play choice, not every scan/render. playQueueTrack receives entry selection, never new ordinary queue. NowPlaying key/current/click by entryId; Compact queue rows retain entries instead of erasing ID; PlaylistBrowser's special "now" list carries queue occurrences through presentation sort/filter. Generic CollectionTrackList may need an optional row identity only for that branch; do not change real playlist Track-ID semantics. No new move/remove UI until first migration gates.
4. Reuse music_queue_items (position,track_id,added_at): add entry_id TEXT UNIQUE NOT NULL and nullable shuffle_position. Reuse music_playback_state: add nullable active_queue_entry_id, validate matching active_track_id. Complete shuffle permutation must be all distinct entry IDs; reject malformed/dangling/foreign references atomically. Base/permutation/cursor structural changes one existing transaction. Preserve occurrence identity/added_at across reorders. Existing replace_queue_and_history must stop reallocating entry IDs; upsert positions or delete/reinsert same IDs atomically with correct constraint ordering. No new DB/service or separate persistent session framework.

### Persistence ownership and CAS

Today musicPersistence compares only Track-ID list and shuffle flag; attached native transitions rely on frontend snapshot for structure while detached native saves through Checkpoint. Preserve existing serialized controller/writer and flush handoff, but extend state writes to carry full occurrence state only on STRUCTURAL changes (not every clock tick). Managed native Controller applies queue structure/selection under existing lock, emits exact entry/permutation; avoid competing full cursor snapshots from React/native writer. Minimal preferred ownership: while native manages session, its serialized storage commits cursor/permutation/structure changes; frontend remains owner of compatibility state and non-transport preferences; current attach/detach flush transfers coherent ownership. If retaining attached frontend structural writer temporarily, explicitly prove delayed native checkpoints cannot overwrite newer cursor and structure before accepting.

PositionOnly WHERE active_track_id=? AND active_queue_entry_id IS ? (null-safe) rejects proven A1→A2 delayed writes. Same entry revisited after another entry needs existing transport key/generation and ordered serialization too; entry CAS alone cannot distinguish two visits to A1. Test delayed callbacks/updates after repeated entry transition instead of timestamp guesses. Queue removal/clear/source replacement leaving no current occurrence keeps recording bookmark unbound, never silently transfers cursor to another repeated row. Missing or disabled source retains occurrence/bookmark.

### Legacy migration and backup

Old position rows prove order, TrackId and added_at only. In one transaction generate distinct stable IDs per old row; preserve count/order/duplicates/added_at and reopen idempotently. Existing activeTrackId:
- exactly one durable matching row: bind safely even if temporarily unavailable;
- multiple/zero: activeEntryId=null, retain original TrackId/position. Cannot deduce from history/position/metadata. No guessed autoplay. Explicit select resolves; explicit Next/Previous with absent cursor can preserve current edge policy (first/last playable).
- Old shuffle=true has no saved permutation. Keep intent and clearly unknown historical order; generate a new order only on explicit user playback/shuffle action, persist exact results thereafter. Never claim old exact shuffle recovered.

C backup V2 preserves recording identity evidence with strict wire projection. These changes need V3, freeze V1/V2 queue/state field columns and keep exact checksum/version validation. V2 identity evidence validation must still run after VERSION bump. Restore genuine V1/V2 packages by migrating occurrences with ambiguity policy, V3 stores exact entry/permutation/cursor; queue before dependent cursor or deferred FK with actual final check. Roundtrip exact logical state and malformed permutation/cursor rejected atomically before activation. C's restored media unavailable until authorized scan remains. History/favorites/Listen and stats still TrackId.

### Future PASS vectors

Reuse existing Rust session/transport and JS playback/queue intent tests, both languages execute common inputs with independent expected outcomes:
- A1 B1 A2 C1: explicit click A1/A2 (one current row), A2 previous B1 and next C1; Next A1→B1→A2→C1→boundary.
- A1 A2 B1: Next A1→A2→B1. RepeatOne EOF A2→A2 restart, RepeatAll wrap valid entry. Adaptive previous threshold restarts exact occurrence.
- Base A1 B1 A2 C1, actual shuffle [C1,A2,A1,B1] selected A2 at1.25s: select two A separately under shuffle, append D retains relative orders, disable B temporarily skips only playback, reenable restores same entry, unshuffle restores base.
- Late A1 checkpoint cannot overwrite A2; delayed old event after returning to same entry doesn't count/overwrite new playback. Track A aggregates consumed playback across A1/A2, no duplicate Listen or pause/seek credit.
- Actual production SQLite/Rust migration tests: genuine V1/V2 and new V3 proof, missing/disabled ID, ambiguous cursor remains null, exact new permutation across reopening, malformed input rollback, history remains TrackId. No mock migration.
- Existing queue intent13, asset lifecycle15 and Listen/SmartDJ must pass on combined release. Earlier queue fixes were validated; don't rewrite their business policy.

### Actual Windows gate (after implementation, use existing run-native-artifact.mjs and musicQueueIntent.mjs)

Reuse actual generated WAV fixture/production scan to obtain Track IDs. Existing root-approved offline seed only after normal app close + own host/WebView release, exact isolated DB, no user data. Production UI actions and native status/independent SQLite evidence, not simulated IPC as user operation. Existing runner uses default GPU safety window and low app-only volume. No RNG debug switches, capture actual displayed permutation from app.

1. Seed ABAC, known legacy bookmark, paused. Click row0 first A → exact row0 current only; row2 A2→exact row2; Next→C; row2 then Previous at0/adaptive disabled→B. Compare native current entry, actual row/accessibility, product snapshot and independent SQLite. Base order unchanged. Also exercise Compact and Collection "now" row selection to distinguish duplicate entries.
2. Independent AAB seed, click first→Next second→Next B. Actual native key/Listen boundary (same Track ID, distinct entry). RepeatOne actual EOF with short generated input/seek then assert correct occurrence and no bogus completion credit from seek; aggregate TrackId A.
3. ABAC shuffle real observed full entry permutation, click A2, seek1.25, pause. Normal close/reopen WITHOUT reseeding; exact actual order/current entry/bookmark restored, no autoplay, SQLite and API agree. Unshuffle restores original base. Use public accessible row position paired with durable entry IDs; a normal stable data attribute may aid automation, not a debug-only behavior.
4. Native tray detach/handoff with duplicates, Next advances by entry, reattach preserves current entry/order/Listen. Extend existing tray harness, no new desktop test framework.
5. Verify actual legacy V1/V2 and V3 via Rust/SQLite; internal backup has no user-facing restore UI. Existing native asset15, queue13, SmartDJ, Listen gates, capture screenshots + raw results. If real window/resources unavailable, state skipped and only retain artifact.

Scope: implement occurrence-based existing selection, navigation, Repeat, exact restoration and compatibility first. Future row-specific move/delete are separate UI affordances; occurrence model should support them without new schema.
