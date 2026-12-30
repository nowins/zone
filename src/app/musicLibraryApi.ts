import { Channel } from "@tauri-apps/api/core";
import { invoke } from "./viewRequests.js";
import type {
  HomePin,
  PinTrackLabel,
  MusicFolder,
  Playlist,
  QueueEntry,
  RepeatMode,
  Track,
  TrackActivityMap,
} from "../types";

export type MusicPlaybackSnapshot = {
  activeTrackId: string | null;
  positionSeconds: number;
  queue: string[]; // Derived Track-ID projection for older clients.
  queueEntries: QueueEntry[];
  activeQueueEntryId: string | null;
  shuffleOrder: string[] | null;
  // Renderer-only ownership marker, never serialized to the music store.
  nativeManaged?: boolean;
  playHistory: string[];
  volume: number;
  shuffle: boolean;
  repeat: RepeatMode;
  selectedPlaylistId: string | null;
};

export type MusicLibrarySnapshot = {
  folders: MusicFolder[];
  tracks: Track[];
  playlists: Playlist[];
  homePins: HomePin[];
  trackActivity: TrackActivityMap;
  playback: MusicPlaybackSnapshot;
  libraryRevision: number;
  hasLibrary: boolean;
};

export type MusicScanWriteResult = {
  folders: string[];
  tracks: Track[];
  skipped: number;
  unavailable?: number;
  libraryRevision: number;
} | { libraryRevision: number; tracks?: never; unavailable?: number };

export type LegacyPlayerStateV1 = {
  librarySchemaVersion?: number;
  folders?: MusicFolder[];
  tracks?: Track[];
  activeTrackId?: string | null;
  queue?: string[];
  playHistory?: string[];
  trackActivity?: TrackActivityMap;
  volume?: number;
  shuffle?: boolean;
  repeat?: RepeatMode;
  playlists?: Playlist[];
  selectedPlaylistId?: string | null;
  homePins?: HomePin[];
};

export type MusicPlaybackStateInput = {
  positionOnly?: boolean;
  activeTrackId?: string | null;
  positionSeconds?: number;
  queue?: string[];
  queueEntries?: QueueEntry[];
  activeQueueEntryId?: string | null;
  shuffleOrder?: string[] | null;
  playHistory?: string[];
  volume?: number;
  shuffle?: boolean;
  repeat?: RepeatMode;
  selectedPlaylistId?: string | null;
};

let openingSnapshot: Promise<MusicLibrarySnapshot> | undefined;

async function readLibrarySnapshot() {
  return invoke<MusicLibrarySnapshot>("music_get_library_snapshot");
}

// Overlap the read with loading App on tray resume. Observe early failures
// immediately, but let the normal restore path handle the original rejection.
export function startLibraryRestore() {
  if (openingSnapshot) return;
  openingSnapshot = readLibrarySnapshot();
  void openingSnapshot.catch(() => {});
}

export function musicGetLibrarySnapshot() {
  const result = openingSnapshot;
  openingSnapshot = undefined;
  return result ?? readLibrarySnapshot();
}

export function musicGetPinTrackLabels(trackIds: string[]) {
  return invoke<PinTrackLabel[]>("music_get_pin_track_labels", { trackIds });
}

export async function musicImportLegacyPlayerState(legacy: LegacyPlayerStateV1) {
  return invoke<MusicLibrarySnapshot>("music_import_legacy_player_state", { legacy });
}

export async function musicScanLibrary(
  folders: MusicFolder[], onProgress: (count: number) => void = () => {},
  changedPaths?: string[], knownRevision?: number,
) {
  const progress = new Channel<number>();
  progress.onmessage = onProgress;
  return invoke<MusicScanWriteResult>("music_scan_library", { folders, progress, changedPaths, knownRevision });
}

export async function musicSavePlaylists(playlists: Playlist[], removedIds?: string[]) {
  return invoke<void>("music_save_playlists", { playlists, removedIds });
}

export async function musicSaveHomePins(pins: HomePin[]) {
  return invoke<void>("music_save_home_pins", { pins });
}

export async function musicSavePlaybackState(playback: MusicPlaybackStateInput) {
  return invoke<void>("music_save_playback_state", { playback });
}

export async function musicClearLibrary() {
  return invoke<void>("music_clear_library");
}

export type MusicPlaySessionStartInput = {
  sessionId: string;
  trackId: string;
  startPositionMs?: number;
  durationMs?: number;
  source?: string;
};

export type MusicPlaySessionEndInput = {
  sessionId: string;
  trackId: string;
  startPositionMs?: number;
  endPositionMs?: number;
  durationMs?: number;
  listenedMs?: number;
  outcome: "playing" | "completed" | "skipped" | "replaced" | "stopped" | "error";
  source?: string;
  maxProgressMs?: number;
};

export type MusicPlaySessionEndResult = {
  trackId: string;
  activity: import("../types").TrackActivity;
  outcome: string;
  countedPlay: boolean;
  countedComplete: boolean;
  countedSkip: boolean;
};

export async function musicSessionStart(session: MusicPlaySessionStartInput) {
  return invoke<void>("music_session_start", { session });
}

export async function musicSessionEnd(session: MusicPlaySessionEndInput) {
  return invoke<MusicPlaySessionEndResult>("music_session_end", { session });
}



export type FeatureJobStatus = {
  pending: number;
  running: number;
  done: number;
  failed: number;
  cancelled: number;
  totalTracks: number;
  analyzerVersion: number;
};

export type SimilarTrackMatch = {
  trackId: string;
  score: number;
  distance: number;
};

export async function musicAnalyzeFeatures(limit = 64) {
  return invoke<FeatureJobStatus>("music_analyze_features", { limit });
}

export async function musicFeatureStatus() {
  return invoke<FeatureJobStatus>("music_feature_status");
}

export async function musicListSimilarTracks(trackId: string, limit = 24) {
  return invoke<SimilarTrackMatch[]>("music_list_similar_tracks", { trackId, limit });
}

export async function musicListTrackFeatures(trackIds?: string[]) {
  return invoke<Record<string, number[]>>("music_list_track_features", { trackIds });
}


export type RadioSeedRecord = {
  kind: "track" | "album" | "artist" | "playlist" | "mixed" | string;
  id: string;
  label: string;
  trackIds: string[];
};

export type RadioSessionRecord = {
  id: string;
  kind: string;
  seed: RadioSeedRecord;
  status: "idle" | "playing" | "exhausted" | "stopped" | string;
  playedIds: string[];
  bannedIds: string[];
  queuedIds: string[];
  skippedIds: string[];
  constraints: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  lastActiveAt: number;
};

export type RadioSessionUpsertInput = {
  id: string;
  kind?: string;
  seed: RadioSeedRecord;
  status: string;
  playedIds?: string[];
  bannedIds?: string[];
  queuedIds?: string[];
  skippedIds?: string[];
  constraints?: Record<string, unknown>;
  createdAt?: number;
  updatedAt?: number;
  lastActiveAt?: number;
};

export async function musicUpsertRadioSession(session: RadioSessionUpsertInput) {
  return invoke<RadioSessionRecord>("music_upsert_radio_session", { session });
}

export async function musicGetRadioSession(sessionId?: string | null) {
  return invoke<RadioSessionRecord | null>("music_get_radio_session", {
    sessionId: sessionId ?? null,
  });
}

export async function musicStopRadioSession(sessionId?: string | null) {
  return invoke<void>("music_stop_radio_session", {
    sessionId: sessionId ?? null,
  });
}

