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
  return (value: T) => {
    const ticket = ++revision;
    const request = tail.then(async () => {
      if (ticket !== revision || value === committed) return;
      await save(value, committed);
      committed = value;
    });
    tail = request.catch(() => {});
    return request;
  };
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
  const { activeTrackId, positionSeconds, queue, playHistory, selectedPlaylistId, volume, shuffle, repeat } = next;
  const changes: MusicPlaybackStateInput = {};
  if (!sameIds(queue, saved.queue)) changes.queue = queue;
  if (!sameIds(playHistory, saved.playHistory)) changes.playHistory = playHistory;
  if (selectedPlaylistId !== saved.selectedPlaylistId) changes.selectedPlaylistId = selectedPlaylistId;
  if (activeTrackId === saved.activeTrackId && shuffle === saved.shuffle && repeat === saved.repeat
    && volume === saved.volume && !Object.keys(changes).length) {
    if (Math.round(positionSeconds * 1000) === Math.round(saved.positionSeconds * 1000)) return;
    if (activeTrackId) return musicSavePlaybackState({ activeTrackId, positionSeconds, positionOnly: true });
  }
  await musicSavePlaybackState({ ...changes, activeTrackId, positionSeconds, volume, shuffle, repeat });
}

export function createMusicPersistence(playback: MusicPlaybackSnapshot, playlists: Playlist[], pins: HomePin[]) {
  return {
    playback: writer(playback, savePlaybackChanges),
    playlists: writer(playlists, savePlaylistChanges),
    pins: writer(pins, async (next, saved) => {
      if (JSON.stringify(next) !== JSON.stringify(saved)) await musicSaveHomePins(next);
    }),
  };
}
