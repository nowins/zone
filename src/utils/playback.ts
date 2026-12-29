import type { QueueEntry, RepeatMode } from "../types";

export type QueueInsertMode = "play_next" | "append_end";

export type QueueMoveResult =
  | { kind: "move"; trackId: string }
  | { kind: "restart"; trackId: string }
  | { kind: "boundary" }
  | { kind: "empty" };

export function playbackSourceKey(track: { id: string; path: string } | null) {
  return track ? `${track.id}\0${track.path}` : null;
}

export function createShuffleOrder(
  queue: string[],
  activeTrackId: string | null,
  random: () => number = Math.random,
) {
  const remaining = [...queue];
  const activeIndex = activeTrackId ? remaining.indexOf(activeTrackId) : -1;
  if (activeIndex >= 0) remaining.splice(activeIndex, 1);

  for (let index = remaining.length - 1; index > 0; index -= 1) {
    const sample = Math.min(0.999999, Math.max(0, random()));
    const target = Math.floor(sample * (index + 1));
    [remaining[index], remaining[target]] = [remaining[target], remaining[index]];
  }

  return activeTrackId && activeIndex >= 0
    ? [activeTrackId, ...remaining]
    : remaining;
}

export function resolveQueueMove(
  queue: string[],
  activeTrackId: string | null,
  delta: 1 | -1,
  repeat: RepeatMode,
): QueueMoveResult {
  if (queue.length === 0) return { kind: "empty" };

  const currentIndex = queue.indexOf(activeTrackId ?? "");
  if (currentIndex < 0) {
    return {
      kind: "move",
      trackId: delta === 1 ? queue[0] : queue[queue.length - 1],
    };
  }

  let nextIndex = currentIndex + delta;
  if (nextIndex < 0 || nextIndex >= queue.length) {
    if (repeat !== "all") return { kind: "boundary" };
    nextIndex = (nextIndex + queue.length) % queue.length;
  }

  const trackId = queue[nextIndex];
  return trackId === activeTrackId
    ? { kind: "restart", trackId }
    : { kind: "move", trackId };
}

export function queueAfterCurrent<T extends { id: string }>(queue: T[], activeTrackId: string | null) {
  if (queue.length === 0) return [];
  const currentIndex = queue.findIndex((item) => item.id === activeTrackId);
  if (currentIndex < 0) return queue;
  return [...queue.slice(currentIndex + 1), ...queue.slice(0, currentIndex)];
}

export function haveSameQueueItems(left: string[], right: string[]) {
  if (left.length !== right.length) return false;
  const counts = new Map<string, number>();
  for (const id of left) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const id of right) {
    const count = counts.get(id) ?? 0;
    if (count === 0) return false;
    if (count === 1) counts.delete(id);
    else counts.set(id, count - 1);
  }
  return counts.size === 0;
}

/** A queue is user intent; availability is only a view for the transport. */
export function projectPlayableQueue(queue: string[], libraryIds: string[]) {
  if (queue.length === 0) return libraryIds;
  const validIds = new Set(libraryIds);
  const playable = queue.filter(id => validIds.has(id));
  return playable.length === queue.length ? queue : playable;
}

/** Initial selection only. A missing selection still owns its saved position. */
export function reconcileActiveTrack(
  activeTrackId: string | null,
  queue: string[],
  libraryIds: string[],
) {
  return activeTrackId ?? projectPlayableQueue(queue, libraryIds)[0] ?? null;
}


function sameQueueOrder(left: string[], right: string[]) {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

export function insertTracksIntoQueue(
  queue: string[],
  activeTrackId: string | null,
  trackIds: string[],
  mode: QueueInsertMode,
) {
  const incoming = uniqueQueueIds(trackIds);
  if (mode === "append_end") {
    const existing = new Set(queue);
    const added = incoming.filter(id => !existing.has(id));
    // A new insertion must not erase previously persisted occurrences, even
    // though this command deliberately doesn't create duplicate positions.
    return added.length ? [...queue, ...added] : queue;
  }
  const nextTracks = incoming.filter(id => id !== activeTrackId);
  if (!nextTracks.length) return queue;
  // Move at most one existing occurrence of each requested track. Keep any
  // other historical occurrences; unique queue-entry identity is separate.
  const moveOnce = new Set(nextTracks);
  const remaining = queue.filter(id => !moveOnce.delete(id));
  const currentIndex = activeTrackId ? remaining.indexOf(activeTrackId) : -1;
  remaining.splice(currentIndex + 1, 0, ...nextTracks);
  return sameQueueOrder(queue, remaining) ? queue : remaining;
}

/** Keep the current actual order of every still playable occurrence. */
function rebasePlaybackOrder(order: string[], playable: string[]) {
  const remaining = new Map<string, number>();
  for (const id of playable) remaining.set(id, (remaining.get(id) ?? 0) + 1);
  const take = (id: string) => {
    const count = remaining.get(id) ?? 0;
    if (!count) return false;
    remaining.set(id, count - 1);
    return true;
  };
  const rebased = order.filter(take);
  for (const id of playable) if (take(id)) rebased.push(id);
  return rebased;
}

/** Plan one user action using the durable queue and its actual playable order.
 * Shuffle is a view of that queue, not a second source for the base order. */
export function planQueueInsertion({
  queue, playbackOrder, libraryIds, activeTrackId, shuffle, trackIds, mode,
}: {
  queue: string[];
  playbackOrder: string[];
  libraryIds: string[];
  activeTrackId: string | null;
  shuffle: boolean;
  trackIds: string[];
  mode: QueueInsertMode;
}) {
  const playable = new Set(libraryIds);
  const incoming = uniqueQueueIds(trackIds).filter(id => playable.has(id));
  // Without a playable cursor, navigation begins at the first playable
  // occurrence; prepend "next" there instead of behind a missing track.
  const anchor = activeTrackId && playable.has(activeTrackId) ? activeTrackId : null;
  const nextTracks = mode === "play_next" ? incoming.filter(id => id !== activeTrackId) : incoming;
  const nextQueue = insertTracksIntoQueue(queue, anchor, nextTracks, mode);
  const added = mode === "append_end" ? nextQueue.length - queue.length : 0;
  if (!nextTracks.length || (mode === "append_end" && !added)) {
    return { queue, shuffleOrder: playbackOrder, changed: false, added: 0 };
  }
  const nextPlayable = projectPlayableQueue(nextQueue, libraryIds);
  const nextOrder = shuffle
    ? insertTracksIntoQueue(rebasePlaybackOrder(playbackOrder, nextPlayable), anchor, nextTracks, mode)
    : nextPlayable;
  const changed = nextQueue !== queue || !sameQueueOrder(playbackOrder, nextOrder);
  return { queue: nextQueue, shuffleOrder: nextOrder, changed, added };
}

export function resolvePreviousAction(
  currentTimeSeconds: number,
  adaptivePrevious: boolean,
  thresholdSeconds = 3,
): "restart" | "previous" {
  if (!adaptivePrevious) return "previous";
  return currentTimeSeconds > thresholdSeconds ? "restart" : "previous";
}

function uniqueQueueIds(ids: string[]) {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

// Queue occurrence identity is intentionally independent of the recording ID.
// Existing entries survive re-materialization of an equivalent user source.
export function createQueueEntry(trackId: string): QueueEntry {
  return { entryId: globalThis.crypto.randomUUID(), trackId };
}

export function reconcileQueueEntries(previous: QueueEntry[], trackIds: string[], allocate = createQueueEntry): QueueEntry[] {
  const byTrack = new Map<string, QueueEntry[]>();
  for (const entry of previous) {
    const list = byTrack.get(entry.trackId) ?? [];
    list.push(entry);
    byTrack.set(entry.trackId, list);
  }
  const next = trackIds.filter(Boolean).map(trackId => byTrack.get(trackId)?.shift() ?? allocate(trackId));
  return previous.length === next.length && previous.every((entry, i) => entry === next[i]) ? previous : next;
}

export function unambiguousEntry(entries: QueueEntry[], trackId: string | null): string | null {
  if (!trackId) return null;
  let match: string | null = null;
  for (const entry of entries) if (entry.trackId === trackId) {
    if (match !== null) return null;
    match = entry.entryId;
  }
  return match;
}

export function rebaseEntryOrder(order: string[], entries: QueueEntry[]) {
  return rebasePlaybackOrder(order, entries.map(entry => entry.entryId));
}

export function playableQueueEntries(entries: QueueEntry[], order: string[] | null, trackIds: string[]) {
  const available = new Set(trackIds);
  const byId = new Map(entries.map(entry => [entry.entryId, entry]));
  const resolved = order ? rebaseEntryOrder(order, entries).flatMap(id => byId.get(id) ?? []) : entries;
  return resolved.filter(entry => available.has(entry.trackId));
}

export type QueueEntryMoveResult =
  | { kind: "move" | "restart"; entry: QueueEntry }
  | { kind: "boundary" | "empty" };

export function resolveQueueEntryMove(queue: QueueEntry[], activeEntryId: string | null, delta: 1 | -1, repeat: RepeatMode): QueueEntryMoveResult {
  const step = resolveQueueMove(queue.map(entry => entry.entryId), activeEntryId, delta, repeat);
  return step.kind === "boundary" || step.kind === "empty" ? step
    : { kind: step.kind, entry: queue.find(entry => entry.entryId === step.trackId)! };
}

/** Track-level insertion policy over explicit occurrences. The identical
 * chosen entry is moved in both base and actual order. Unavailable entries
 * remain in the full durable permutation and are filtered only at playback. */
export function planQueueEntryInsertion({
  entries, order, availableTrackIds, activeEntryId, shuffle, trackIds, mode, allocate = createQueueEntry,
}: {
  entries: QueueEntry[]; order: string[] | null; availableTrackIds: string[]; activeEntryId: string | null;
  shuffle: boolean; trackIds: string[]; mode: QueueInsertMode; allocate?: (trackId: string) => QueueEntry;
}) {
  const available = new Set(availableTrackIds);
  const incoming = uniqueQueueIds(trackIds).filter(id => available.has(id));
  const current = entries.find(entry => entry.entryId === activeEntryId);
  const anchor = current && available.has(current.trackId) ? current.entryId : null;
  const byId = new Map(entries.map(entry => [entry.entryId, entry]));
  const actual = order ? rebaseEntryOrder(order, entries) : entries.map(entry => entry.entryId);
  const selected: QueueEntry[] = [];
  for (const trackId of incoming) {
    if (mode === "append_end") {
      if (!entries.some(entry => entry.trackId === trackId)) selected.push(allocate(trackId));
      continue;
    }
    if (current?.trackId === trackId) continue;
    // Prefer the nearest occurrence already ahead; otherwise retain/move
    // the first matching occurrence in the durable base.
    const at = anchor ? actual.indexOf(anchor) : -1;
    const existing = actual.slice(at + 1).map(id => byId.get(id)).find(entry => entry?.trackId === trackId)
      ?? entries.find(entry => entry.trackId === trackId);
    selected.push(existing ?? allocate(trackId));
  }
  if (!selected.length) return { entries, order, changed: false, added: 0 };
  const chosen = new Set(selected.map(entry => entry.entryId));
  const move = <T,>(values: T[], selectedValues: T[], id: (item: T) => string) => {
    const next = values.filter(item => !chosen.has(id(item)));
    const at = anchor ? next.findIndex(item => id(item) === anchor) : -1;
    next.splice(mode === "append_end" ? next.length : at + 1, 0, ...selectedValues);
    return next;
  };
  const nextEntries = move(entries, selected, entry => entry.entryId);
  const nextOrder = shuffle ? move(actual, selected.map(entry => entry.entryId), id => id) : null;
  const changed = !sameQueueOrder(entries.map(e => e.entryId), nextEntries.map(e => e.entryId))
    || (shuffle && !sameQueueOrder(actual, nextOrder!));
  return { entries: changed ? nextEntries : entries, order: changed ? nextOrder : order, changed,
    added: mode === "append_end" ? selected.length : 0 };
}
