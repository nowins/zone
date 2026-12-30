import type { HomePin, Playlist } from "../types";
import {
  musicSaveHomePins, musicSavePlaybackState, musicSavePlaylists,
  type MusicPlaybackSnapshot, type MusicPlaybackStateInput,
} from "./musicLibraryApi";

// Serialize each domain independently. Compare at dispatch, not enqueue: the
// previous request may have failed, or the user may have reverted while it ran.
function writer<T>(initial: T, save: (value: T, committed: T) => Promise<void>) {
  let committed = initial;
  let tail = Promise.resolve();
  let revision = 0;
  const write = (value: T) => {
    const ticket = ++revision;
    const request = tail.then(async () => {
      if (ticket !== revision || value === committed) return;
      await save(value, committed);
      committed = value;
    });
    tail = request.catch(() => {});
    return request;
  };
  return Object.assign(write, { drain: () => tail });
}

function sameIds(a: string[], b: string[]) {
  return a === b || (a.length === b.length && a.every((id, i) => id === b[i]));
}

function samePlaylist(a: Playlist, b: Playlist | undefined) {
  if (a === b) return true;
  if (!b || a.name !== b.name || a.description !== b.description) return false;
  if (a.kind === "smart" || b.kind === "smart") {
    return a.kind === "smart" && b.kind === "smart" && sameIds(a.excludedTrackIds, b.excludedTrackIds)
      && JSON.stringify(a.smart) === JSON.stringify(b.smart);
  }
  return sameIds(a.trackIds, b.trackIds);
}

async function savePlaylistChanges(next: Playlist[], saved: Playlist[]) {
  const old = new Map(saved.map(item => [item.id, item]));
  const changed = next.filter(item => {
    const previous = old.get(item.id);
    old.delete(item.id);
    return !samePlaylist(item, previous);
  });
  if (changed.length || old.size) await musicSavePlaylists(changed, [...old.keys()]);
}

async function savePlaybackChanges(next: MusicPlaybackSnapshot, saved: MusicPlaybackSnapshot) {
  const { activeTrackId, activeQueueEntryId, positionSeconds, queueEntries, shuffleOrder,
    playHistory, selectedPlaylistId, volume, shuffle, repeat } = next;
  const changes: MusicPlaybackStateInput = {};
  if (selectedPlaylistId !== saved.selectedPlaylistId) changes.selectedPlaylistId = selectedPlaylistId;
  // Managed native transport serializes cursor/structure and clocks through its
  // writer. A late React snapshot must never overtake its new occurrence.
  if (next.nativeManaged) {
    if (Object.keys(changes).length) await musicSavePlaybackState(changes);
    return;
  }
  const switchedOwner = Boolean(saved.nativeManaged);
  if (switchedOwner || (queueEntries !== saved.queueEntries && (queueEntries.length !== saved.queueEntries.length ||
      queueEntries.some((entry,i) => entry.entryId !== saved.queueEntries[i].entryId || entry.trackId !== saved.queueEntries[i].trackId)))) {
    changes.queueEntries = queueEntries;
  }
  const sameOrder = shuffleOrder === saved.shuffleOrder || (shuffleOrder !== null && saved.shuffleOrder !== null && sameIds(shuffleOrder,saved.shuffleOrder));
  if (switchedOwner || !sameOrder || changes.queueEntries) changes.shuffleOrder = shuffleOrder;
  if (switchedOwner || !sameIds(playHistory, saved.playHistory)) changes.playHistory = playHistory;
  if (!switchedOwner && activeTrackId === saved.activeTrackId && activeQueueEntryId === saved.activeQueueEntryId &&
    shuffle === saved.shuffle && repeat === saved.repeat && volume === saved.volume && !Object.keys(changes).length) {
    if (Math.round(positionSeconds * 1000) === Math.round(saved.positionSeconds * 1000)) return;
    if (activeTrackId) return musicSavePlaybackState({ activeTrackId, activeQueueEntryId, positionSeconds, positionOnly: true });
  }
  await musicSavePlaybackState({ ...changes, activeTrackId, activeQueueEntryId, positionSeconds, volume, shuffle, repeat });
}

export function createMusicPersistence(playback: MusicPlaybackSnapshot, playlists: Playlist[], pins: HomePin[],
  awaitNativeRelease?: () => Promise<void>) {
  return {
    playback: writer(playback, async (next,saved) => {
      // Native may still own a final checkpoint even after fallback/close
      // removed its view. Do not dispatch compatibility writes ahead of it.
      if (!next.nativeManaged && awaitNativeRelease) await awaitNativeRelease();
      await savePlaybackChanges(next,saved);
    }),
    playlists: writer(playlists, savePlaylistChanges),
    pins: writer(pins, async (next, saved) => {
      if (JSON.stringify(next) !== JSON.stringify(saved)) await musicSaveHomePins(next);
    }),
  };
}
