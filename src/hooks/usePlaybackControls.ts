import { cancelPodcastNetworkRequest, newPodcastNetworkRequestId, podcastProtocolRequestUrl } from "../utils/podcastNetwork.js";
import { recordDiagnostic } from "../utils/diagnostics";
import { NativePlayback, nativeMusicAvailable, type NativeConnection, type NativeRelease, type Status } from "./nativePlayback";
import { usePodcastRecovery } from "./usePodcastRecovery";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { openMusicMedia } from "../utils/musicMedia";
import { uniqueIds } from "../utils/music";
import { createIdleBeatFrame } from "../utils/beatAnalysis";
import {
  createShuffleOrder,
  planQueueEntryInsertion,
  reconcileQueueEntries,
  rebaseEntryOrder,
  playableQueueEntries,
  resolveQueueEntryMove,
  type QueueEntryMoveResult,
  playbackSourceKey,
  resolvePreviousAction,
  type QueueInsertMode,
} from "../utils/playback";
import {
  patchPlaybackBehaviorSettings,
  readPlaybackBehaviorSettings,
  type PlaybackBehaviorSettings,
} from "../app/playbackSettings";
import {
  isCurrentPlayAttempt,
  podcastStatusForCanPlay,
  podcastStatusForPause,
  podcastStatusForWaiting,
  resolvePodcastResumePosition,
  resolvePodcastStartPosition,
} from "../utils/playbackTransport";
import { createTrackActivity } from "../utils/smartPlaylist";
import {
  createSmartDjSession,
  materializeSmartDjQueue,
  noteSmartDjSkip,
  syncSmartDjSessionWithQueue,
  toRadioSessionUpsert,
  type PersistedSmartDjSession,
  fromPersistedSmartDjSession,
  type SmartDjContext,
  type SmartDjSeed,
  type SmartDjSession,
} from "../utils/smartDj";
import {
  musicGetRadioSession,
  musicListTrackFeatures,
  musicSessionEnd,
  musicSessionStart,
  musicStopRadioSession,
  musicUpsertRadioSession,
} from "../app/musicLibraryApi";
import { createPlaybackPosition, usePlaybackPosition } from "./usePlaybackPosition";
import { scheduleBackgroundTask } from "../utils/backgroundTask";
import type { AudioEngineHandle } from "./useAudioEngine";
import type {
  PodcastPendingResume,
  PodcastTransportBridge,
} from "./podcastTransport";
import type {
  PodcastPlayback,
  QueueEntry,
  RepeatMode,
  Track,
  TrackActivityMap,
} from "../types";

// The renderer has one durable radio active-session pointer. Keep its writes
// ordered even if React replaces the playback hook in this renderer.
let radioPersistence: Promise<void> = Promise.resolve();
let radioRestoreSuppressed = false;

export type PlaybackSession = {
  sessionId: string;
  trackId: string;
  startedAt: number;
  startPosition: number;
  maxProgress: number;
  listenedMs: number;
  clockPosition: number;
  consuming: boolean;
  source: string;
  durationHint: number | null;
  countedPlay: boolean;
  countedComplete: boolean;
  finalized: boolean;
};

/** Late-bound surface for podcast domain → transport (seek / arm / intent). */
export type PlaybackControlsHandle = {
  seek: (value: number) => void;
  togglePlay: () => void;
  pausePlayback?: () => void;
  /** Arm autoplay before `activePodcastEpisode` changes to a new source. */
  armPodcastPlay: (options: {
    episodeId: string;
    positionSeconds?: number | null;
  }) => void;
  /** Intent false + invalidate in-flight play (music takeover, sleep deadline). */
  clearPlaybackIntent: () => void;
  /** Intent only (episode end / autofill idle without invalidating source). */
  setPlaybackIntent: (value: boolean) => void;
  clearPendingPodcastStart: () => void;
  /** Pending resume position while media hydrates (for progress flush). */
  peekPendingResumePosition: (episodeId: string | null) => number | null;
  /** Whether this episode is both bound to audio.src and actually started. */
  hasEpisodeStartedOnDevice: (episodeId: string) => boolean;
};

export type ActivePlayback =
  | { kind: "podcast"; episode: PodcastPlayback }
  | { kind: "music"; track: Track }
  | null;

type UsePlaybackControlsParams = {
  audioRef: React.RefObject<HTMLAudioElement | null>;
  showActionNotice: (message: string) => void;
  audioEngineRef: React.MutableRefObject<AudioEngineHandle | null>;
  playbackSessionRef: React.MutableRefObject<PlaybackSession | null>;
  tracks: Track[];
  restored: boolean;
  persistenceReady?: boolean;
  subscribeToMusicProgress?: boolean;
  beforeNativeLoad?: () => Promise<void>;
  setTrackActivity: React.Dispatch<React.SetStateAction<TrackActivityMap>>;
  getSmartDjContext?: () => SmartDjContext;
  activeTrackId: string | null;
  setActiveTrackId: React.Dispatch<React.SetStateAction<string | null>>;
  queueEntries: QueueEntry[];
  setQueueEntries: React.Dispatch<React.SetStateAction<QueueEntry[]>>;
  activeQueueEntryId: string | null;
  setActiveQueueEntryId: React.Dispatch<React.SetStateAction<string | null>>;
  playHistory: string[];
  setPlayHistory: React.Dispatch<React.SetStateAction<string[]>>;
  podcast: PodcastTransportBridge;
};

export function usePlaybackControls({
  audioRef,
  showActionNotice,
  audioEngineRef,
  playbackSessionRef,
  tracks,
  restored,
  persistenceReady = true,
  subscribeToMusicProgress = true,
  beforeNativeLoad,
  setTrackActivity,
  getSmartDjContext,
  activeTrackId,
  setActiveTrackId,
  queueEntries,
  setQueueEntries,
  activeQueueEntryId,
  setActiveQueueEntryId,
  playHistory,
  setPlayHistory,
  podcast,
}: UsePlaybackControlsParams) {
  const persistedMusicSessionIdsRef = useRef(new Set<string>());
  const persistenceReadyRef = useRef(persistenceReady);
  persistenceReadyRef.current = persistenceReady;
  const {
    activePodcastEpisode,
    cancelPendingQueueConsume,
    setPodcastPlaybackStatus,
    podcastPlaybackRate,
    podcastSessionHydrated,
    cancelPodcastSessionRestore,
    clearActivePodcast,
    flushPodcastProgress,
    persistPodcastProgress,
    resumePodcastProgressWrites,
    consumePendingPodcastQueueEpisode,
    handleEpisodeEnded,
  } = podcast;

  // Local mirror of the active podcast episode; all mutations flow through state.
  const activePodcastEpisodeRef = useRef(podcast.activePodcastEpisode);
  activePodcastEpisodeRef.current = podcast.activePodcastEpisode;

  // Transport owns which episode is bound to audio.src and which actually started.
  const podcastAudioEpisodeRef = useRef<string | null>(null);
  const podcastPlaybackStartedEpisodeRef = useRef<string | null>(null);

  // Transport owns play-attempt generation, autoplay intent, and resume bookkeeping.
  const audioPlayAttemptRef = useRef(0);
  const podcastPlaybackIntentRef = useRef(false);
  const musicPlaybackIntentRef = useRef(false);
  const musicPositionRef = useRef<{ trackId: string; position: number } | null>(null);
  const pendingMusicResumeRef = useRef<{ trackId: string; position: number; continuity?: boolean } | null>(null);
  const pendingPodcastStartRef = useRef<{ episodeId: string; position: number } | null>(null);
  const pendingPodcastResumeRef = useRef<PodcastPendingResume | null>(null);
  const activeAudioSourceKeyRef = useRef<string | null>(null);
  const mediaReadyRef = useRef<{ key: string | null; ensure: () => Promise<void>; recover: () => Promise<boolean>; hasBoundMedia: () => boolean } | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [positionSource] = useState(createPlaybackPosition);
  const setProgress = positionSource.set;
  const observePosition = activePodcastEpisode || subscribeToMusicProgress;
  const progress = usePlaybackPosition(observePosition ? positionSource : positionSource.read(), "transport");
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.8);
  const [shuffle, setShuffleFlag] = useState(false);
  const [shuffleOrder, setShuffleOrder] = useState<string[] | null>(null);
  const [repeat, setRepeat] = useState<RepeatMode>("off");
  const [queueInsertMode, setQueueInsertMode] = useState<QueueInsertMode>(
    () => readPlaybackBehaviorSettings().queueInsertMode,
  );
  const [adaptivePrevious, setAdaptivePrevious] = useState(
    () => readPlaybackBehaviorSettings().adaptivePrevious,
  );
  const [closeToTray, setCloseToTray] = useState(
    () => readPlaybackBehaviorSettings().closeToTray,
  );
  const smartDjSessionRef = useRef<SmartDjSession | null>(null);
  const smartDjVectors = useRef<SmartDjContext["featureVectors"]>();
  const radioRequest = useRef(0);
  const trackActivityRef = useRef<TrackActivityMap>({});

  const analysisSourceRef = useRef<string | null>(null);
  const nativeRef = useRef<NativePlayback | null>(null);
  const connectionRef = useRef<NativeConnection | null>(null);
  const releaseRef = useRef<NativeRelease | null>(null);
  const live = useRef({ handleTimeUpdate, onEnded, acceptNativeTrack });
  live.current = { handleTimeUpdate, onEnded, acceptNativeTrack };

  function currentMedia() { return nativeRef.current ?? audioRef.current; }

  async function awaitNativeRelease() {
    if (releaseRef.current) await releaseRef.current.done;
  }

  function retireNative() {
    const source = nativeRef.current;
    if (!source) return;
    nativeRef.current = null;
    const release = source.close();
    releaseRef.current = release;
    void release.done.then(() => {
      if (releaseRef.current === release) releaseRef.current = null;
    }, () => {
      recordDiagnostic({ domain: "music", event: "native_release", outcome: "error" });
    });
  }

  useEffect(() => {
    const previous = playbackSessionRef.current;
    if (previous && !previous.finalized) finalizeSession(previous, "replaced");
    playbackSessionRef.current = null;
  }, [activePodcastEpisode?.episodeId, activeTrackId, activeQueueEntryId]);

  function beginMusicSession(trackId: string, source: "queue" | "restart", position: number) {
    if (nativeRef.current?.managed) {
      setPlayHistory(current => current[0] === trackId ? current
        : [trackId, ...current.filter(id => id !== trackId)].slice(0, 24));
      return;
    }
    const previous = playbackSessionRef.current;
    const now = Date.now();
    if (previous && !previous.finalized && previous.trackId === trackId) {
      previous.clockPosition = position;
      previous.consuming = true;
      return;
    }
    const sessionId = `music-${trackId}-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const duration = currentMedia()?.duration;
    const durationHint = duration && Number.isFinite(duration) && duration > 0 ? duration : null;
    playbackSessionRef.current = {
      sessionId, trackId, startedAt: now, startPosition: position, maxProgress: position,
      listenedMs: 0, clockPosition: position, consuming: true, source, durationHint,
      countedPlay: false, countedComplete: false, finalized: false,
    };
    setPlayHistory(current => current[0] === trackId ? current
      : [trackId, ...current.filter(id => id !== trackId)].slice(0, 24));
    if (!persistenceReadyRef.current) return;
    persistedMusicSessionIdsRef.current.add(sessionId);
    void musicSessionStart({
      sessionId, trackId, source, startPositionMs: Math.round(position * 1000),
      durationMs: durationHint === null ? undefined : Math.round(durationHint * 1000),
    }).catch((error) => {
      if (import.meta.env.DEV) console.warn("[stats] session start failed", error);
    });
  }

  const activeTrack = useMemo(
    () => tracks.find((track) => track.id === activeTrackId) ?? null,
    [tracks, activeTrackId],
  );
  const activePlayback: ActivePlayback = useMemo(() => {
    if (!podcastSessionHydrated) return null;
    if (activePodcastEpisode) return podcast.podcastPreferencesReady===false ? null : { kind: "podcast" as const, episode: activePodcastEpisode };
    if (activeTrack) return { kind: "music" as const, track: activeTrack };
    return null;
  }, [activePodcastEpisode, activeTrack, podcastSessionHydrated, podcast.podcastPreferencesReady]);
  const unavailableMusicTrackId = podcastSessionHydrated && !activePodcastEpisode && !activeTrack ? activeTrackId : null;
  const activePlaybackSourceKey = activePlayback?.kind === "podcast"
    ? `podcast\0${activePlayback.episode.episodeId}\0${activePlayback.episode.playbackLocalPath ?? "stream"}`
    : activePlayback
      ? `music\0${activeQueueEntryId ?? ""}\0${playbackSourceKey(activePlayback.track)}`
      : null;
  // Layout commits precede the previous passive source cleanup. A new path
  // with the same available logical ID is a confirmed relocation, not an
  // explicit track selection. Keep an actual native session across that move.
  const committedSourceRef = useRef<{ trackId: string | null; entryId: string | null; key: string | null }>({ trackId: null, entryId: null, key: null });
  useLayoutEffect(() => {
    committedSourceRef.current = {
      trackId: activePlayback?.kind === "music" ? activePlayback.track.id : null,
      entryId: activeQueueEntryId,
      key: activePlaybackSourceKey,
    };
  }, [activePlaybackSourceKey, activePlayback?.kind]);

  const queue = useMemo(() => queueEntries.map(entry => entry.trackId), [queueEntries]);
  const libraryIds = useMemo(() => tracks.map(track => track.id), [tracks]);
  const fullShuffleOrder = useMemo(() => shuffle && shuffleOrder
    ? rebaseEntryOrder(shuffleOrder, queueEntries) : null, [shuffle, shuffleOrder, queueEntries]);
  const playbackQueueEntries = useMemo(() => playableQueueEntries(queueEntries, fullShuffleOrder, libraryIds),
    [queueEntries, fullShuffleOrder, libraryIds]);
  const playbackQueueIds = useMemo(() => playbackQueueEntries.map(entry => entry.trackId), [playbackQueueEntries]);
  const queueInsertionRef = useRef({ entries: queueEntries, order: fullShuffleOrder });
  useLayoutEffect(() => {
    queueInsertionRef.current = { entries: queueEntries, order: fullShuffleOrder };
  }, [queueEntries, fullShuffleOrder]);

  function setShuffle(value: boolean) {
    setShuffleFlag(value);
    setShuffleOrder(current => value
      ? current ?? createShuffleOrder(queueEntries.map(entry => entry.entryId), activeQueueEntryId)
      : null);
  }

  function restoreQueueOrder(value: boolean, order: string[] | null) {
    setShuffleFlag(value);
    // Legacy shuffle flag without a recorded permutation is explicitly unknown.
    setShuffleOrder(value ? order : null);
  }

  function replaceQueue(trackIds: string[], selected?: string) {
    const next = reconcileQueueEntries(queueInsertionRef.current.entries, trackIds);
    const selectedEntry = selected === undefined ? null : next.find(entry => entry.trackId === selected)?.entryId ?? null;
    const order = shuffle ? createShuffleOrder(next.map(entry => entry.entryId), selectedEntry ?? activeQueueEntryId) : null;
    queueInsertionRef.current = { entries: next, order };
    setQueueEntries(next);
    if (shuffle) setShuffleOrder(order);
    return selectedEntry;
  }

  function nativeProgram() {
    return {
      queueEntries, shuffled: fullShuffleOrder, shuffleEnabled: shuffle, availableTrackIds: uniqueIds(playbackQueueEntries.map(entry => entry.trackId)),
      activeQueueEntryId, repeat, adaptivePrevious,
      history: playHistory, radio: smartDjSessionRef.current?.id ?? null,
    };
  }

  useEffect(() => {
    if (persistenceReady) nativeRef.current?.configure(nativeProgram());
  }, [queueEntries, fullShuffleOrder, shuffle, libraryIds, activeQueueEntryId, repeat, adaptivePrevious, persistenceReady]);

  function acceptNativeTrack(state: Status) {
    beginPlayAttempt();
    const fallback = state.event === "fallback";
    const same = activeTrackId === state.id && activeQueueEntryId === (state.activeQueueEntryId ?? null);
    musicPlaybackIntentRef.current = fallback ? (!same || musicPlaybackIntentRef.current) : state.playing;
    musicPositionRef.current = { trackId: state.id, position: state.position };
    pendingMusicResumeRef.current = fallback ? musicPositionRef.current : null;
    if (state.change) {
      setPlayHistory(state.change.history);
      if (typeof state.change.shuffleEnabled === "boolean") setShuffleFlag(state.change.shuffleEnabled);
      if (state.change.shuffled) setShuffleOrder(state.change.shuffled);
      else if (state.change.shuffleEnabled === false) setShuffleOrder(null);
      const refill = state.change.refill;
      if (refill && smartDjSessionRef.current?.id === refill.session) {
        maintainSmartDjAfterMove(refill.skip ? "user" : "ended", refill.departed, state.id);
      }
      const ongoing = state.change.continuing;
      if (fallback && same && ongoing) {
        playbackSessionRef.current = { ...ongoing, trackId: state.id, startedAt: Date.now(),
          clockPosition: state.position, consuming: false, countedPlay: false, countedComplete: false, finalized: false };
        persistedMusicSessionIdsRef.current.add(ongoing.sessionId);
      }
    }
    setActiveTrackId(state.id);
    setActiveQueueEntryId(state.activeQueueEntryId ?? null);
    setProgress(state.position);
    setDuration(state.duration);
    setIsPlaying(state.playing);
    if (state.event === "transport" && same && state.playing && activeTrack &&
        analysisSourceRef.current !== activePlaybackSourceKey) {
      analysisSourceRef.current = activePlaybackSourceKey;
      void audioEngineRef.current?.preAnalyzeBeatGrid(activeTrack);
    }
  }

  const activePlaybackIndex = useMemo(() => playbackQueueEntries.findIndex(entry => entry.entryId === activeQueueEntryId),
    [playbackQueueEntries, activeQueueEntryId]);
  const canMovePrevious = !activePodcastEpisode && (activePlaybackIndex < 0
    ? playbackQueueEntries.length > 0
    : Boolean(activeTrack) && (repeat === "all" ? playbackQueueEntries.length > 1 : activePlaybackIndex > 0));
  const canMoveNext = !activePodcastEpisode && (activePlaybackIndex < 0
    ? playbackQueueEntries.length > 0
    : Boolean(activeTrack) && (repeat === "all"
      ? playbackQueueEntries.length > 1
      : activePlaybackIndex < playbackQueueEntries.length - 1));

  useEffect(() => {
    if (!restored) return;
    if (!queueEntries.length && libraryIds.length) {
      const next = reconcileQueueEntries([], libraryIds);
      setQueueEntries(next);
      // Initial library selection only; an already stored unknown bookmark
      // is not reassigned to an independently generated entry.
      if (!activeTrackId) {
        setActiveTrackId(next[0].trackId);
        setActiveQueueEntryId(next[0].entryId);
      }
      return;
    }
    if (activeQueueEntryId && !queueEntries.some(entry => entry.entryId === activeQueueEntryId && entry.trackId === activeTrackId)) {
      setActiveQueueEntryId(null);
    }
    if (!activeTrackId && playbackQueueEntries[0]) {
      setActiveTrackId(playbackQueueEntries[0].trackId);
      setActiveQueueEntryId(playbackQueueEntries[0].entryId);
    }
  }, [restored, queueEntries, libraryIds, activeTrackId, activeQueueEntryId]);

  function beginPlayAttempt() {
    const playAttempt = audioPlayAttemptRef.current + 1;
    audioPlayAttemptRef.current = playAttempt;
    return playAttempt;
  }

  function setPlaybackIntent(value: boolean) {
    if (!value) podcast.cancelPendingPodcastAutofill();
    podcastPlaybackIntentRef.current = value;
  }

  function clearPlaybackIntent() {
    podcast.cancelPendingPodcastAutofill();
    podcastPlaybackIntentRef.current = false;
    musicPlaybackIntentRef.current = false;
    beginPlayAttempt();
  }

  function clearPendingPodcastStart() {
    pendingPodcastStartRef.current = null;
  }

  function armPodcastPlay(options: {
    episodeId: string;
    positionSeconds?: number | null;
  }) {
    sampleMusicClock();
    const musicSession = playbackSessionRef.current;
    if (musicSession) musicSession.consuming = false;
    musicPlaybackIntentRef.current = false;
    const requested = options.positionSeconds;
    pendingPodcastStartRef.current =
      requested === null || requested === undefined || !Number.isFinite(requested)
        ? null
        : { episodeId: options.episodeId, position: Math.max(0, requested) };
    podcastPlaybackIntentRef.current = true;
    beginPlayAttempt();
    currentMedia()?.pause();
  }

  function peekPendingResumePosition(episodeId: string | null) {
    const pending = pendingPodcastResumeRef.current;
    if (!episodeId || !pending || pending.episodeId !== episodeId) return null;
    return pending.position;
  }

  function hasEpisodeStartedOnDevice(episodeId: string) {
    return (
      podcastAudioEpisodeRef.current === episodeId
      && podcastPlaybackStartedEpisodeRef.current === episodeId
    );
  }

  /**
   * Single success/failure gate for audio.play().
   * Callers that already bumped `audioPlayAttemptRef` pass `playAttempt`.
   */
  function runPlayAttempt(options: {
    sourceKey: string | null;
    podcastEpisodeId: string | null;
    playAttempt?: number;
    resumeGraph?: () => void | Promise<void>;
    restart?: boolean;
  }) {
    const audio = currentMedia();
    if (!audio) return;
    const playAttempt = options.playAttempt ?? beginPlayAttempt();
    const { sourceKey, podcastEpisodeId } = options;
    const resumeGraph = options.resumeGraph
      ?? (() => audioEngineRef.current?.resumeAudioGraph());

    // Only an actual play request warrants a decoded beat window. Resume reuses it.
    if (activePlayback && sourceKey && sourceKey === activePlaybackSourceKey && analysisSourceRef.current !== sourceKey) {
      if (activePlayback.kind === "music") {
        analysisSourceRef.current = sourceKey;
        void audioEngineRef.current?.preAnalyzeBeatGrid(activePlayback.track);
      }
    }

    const started = performance.now();
    recordDiagnostic({ domain: podcastEpisodeId ? "podcast" : "music", event: "play_attempt", attempt: playAttempt });
    const release = audio === audioRef.current && releaseRef.current;
    const pendingMedia = mediaReadyRef.current;
    const mediaReady = audio === audioRef.current && pendingMedia && pendingMedia.key === sourceKey
      ? pendingMedia.ensure() : null;
    const startedPlayback = release || mediaReady ? Promise.all([release ? release.done : undefined, mediaReady]).then(() => {
      if (committedSourceRef.current.key !== sourceKey || !isCurrentPlayAttempt({ sourceKey, attempt: playAttempt }, audioPlayAttemptRef.current, activeAudioSourceKeyRef.current)) return;
      return audio.play();
    }) : audio.play();
    void startedPlayback
      .then(() => {
        if (
          committedSourceRef.current.key !== sourceKey || !isCurrentPlayAttempt(
            { sourceKey, attempt: playAttempt },
            audioPlayAttemptRef.current,
            activeAudioSourceKeyRef.current,
          )
        ) return;
        setIsPlaying(true);
        if (podcastEpisodeId) {
          podcastPlaybackStartedEpisodeRef.current = podcastEpisodeId;
          setPodcastPlaybackStatus("playing");
          consumePendingPodcastQueueEpisode(podcastEpisodeId, podcastAudioEpisodeRef.current);
        } else if (activePlayback?.kind === "music" && !audio.paused) {
          beginMusicSession(activePlayback.track.id, options.restart ? "restart" : "queue",
            options.restart ? 0 : audio.currentTime);
        }
        recordDiagnostic({ domain: podcastEpisodeId ? "podcast" : "music", event: "play_result", outcome: "ok", attempt: playAttempt, elapsedMs: performance.now() - started });
        if (audio === audioRef.current) void resumeGraph();
      })
      .catch(() => {
        if (
          committedSourceRef.current.key !== sourceKey || !isCurrentPlayAttempt(
            { sourceKey, attempt: playAttempt },
            audioPlayAttemptRef.current,
            activeAudioSourceKeyRef.current,
          )
        ) return;
        recordDiagnostic({ domain: podcastEpisodeId ? "podcast" : "music", event: "play_result", outcome: "error", attempt: playAttempt, elapsedMs: performance.now() - started });
        showActionNotice("无法开始播放，请重试");
        setIsPlaying(false);
        if (podcastEpisodeId && activePodcastEpisodeRef.current) {
          setPodcastPlaybackStatus("error");
        } else if (!podcastEpisodeId && !nativeRef.current?.managed) {
          // A failed first start has no Listen. A compatibility fallback that
          // cannot resume an existing native Listen must still settle it once.
          if (audio === audioRef.current) musicPlaybackIntentRef.current = false;
          sampleMusicClock();
          const session = playbackSessionRef.current;
          if (session && session.trackId === activeTrackId) finalizeSession(session, "error");
        }
      });
  }

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const {
      visualizerUnavailableRef,
      realtimeBeatRef,
      offlineBeatGridRef,
      beatFrameRef,
      cancelBeatAnalysis,
      resumeAudioGraph,
      publishIdleBeatFrame,
      publishPodcastVisualizerReset,
    } = audioEngineRef.current!;
    cancelBeatAnalysis();
    analysisSourceRef.current = null;
    const sourceKey = activePlaybackSourceKey;
    const playAttempt = beginPlayAttempt();
    activeAudioSourceKeyRef.current = sourceKey;
    mediaReadyRef.current = null;
    const existing = nativeRef.current;
    const connection = activePlayback?.kind === "music" && connectionRef.current?.state.id === activePlayback.track.id && (connectionRef.current?.state.activeQueueEntryId ?? null) === activeQueueEntryId
      ? connectionRef.current : undefined;
    const adopting = existing && activePlayback?.kind === "music" && existing.id === activePlayback.track.id && existing.entryId === activeQueueEntryId;
    const compatible = adopting && existing.fallback;
    if (existing && (!adopting || compatible)) retireNative();
    if (!activePlayback) {
      if(activePodcastEpisodeRef.current && podcast.podcastPreferencesReady===false) {
        podcastAudioEpisodeRef.current=null;
        pendingPodcastResumeRef.current=null;
        audio.pause();audio.removeAttribute("src");audio.load();
        setIsPlaying(false);
        setPodcastPlaybackStatus(podcastPlaybackIntentRef.current?"loading":"paused");
        return;
      }
      podcastAudioEpisodeRef.current = null;
      podcastPlaybackStartedEpisodeRef.current = null;
      pendingPodcastStartRef.current = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      // A disappeared selection is unavailable, not replaced. Stop sound and
      // keep its bookmark so the same ID can reappear without autoplay.
      if (unavailableMusicTrackId) {
        // A view can reattach after its live file disappeared. Close that
        // acquired lease rather than leave an invisible transport playing.
        const attached = connectionRef.current;
        if (attached?.state.id === unavailableMusicTrackId) {
          const quiet = () => {};
          connectionRef.current = null;
          nativeRef.current = new NativePlayback(attached.state.id, attached.state.activeQueueEntryId ?? null, volume, null, {
            loaded: () => 0, time: quiet, ended: quiet, track: quiet, stopped: quiet, failed: quiet,
          }, undefined, attached);
          retireNative();
        }
        musicPlaybackIntentRef.current = false;
        pendingMusicResumeRef.current = { trackId: unavailableMusicTrackId, position: getMusicPosition() };
      }
      setProgress(0);
      setDuration(0);
      setIsPlaying(false);
      setPodcastPlaybackStatus("idle");
      return;
    }

    const podcastEpisodeId = activePlayback.kind === "podcast"
      ? activePlayback.episode.episodeId
      : null;
    podcastAudioEpisodeRef.current = podcastEpisodeId;
    const requestId = activePlayback.kind === "podcast" && !activePlayback.episode.playbackLocalPath
      ? newPodcastNetworkRequestId() : null;
    const cancelSourceRequest = () => {
      if (requestId) void cancelPodcastNetworkRequest(requestId).catch(() => {});
    };
    const sourceUrl = activePlayback.kind === "podcast"
      ? activePlayback.episode.playbackLocalPath
        ? convertFileSrc(activePlayback.episode.playbackLocalPath, "zone-audio")
        : podcastProtocolRequestUrl(convertFileSrc(activePlayback.episode.episodeId, "zone-podcast"), requestId!)
      : null;
    visualizerUnavailableRef.current = false;
    realtimeBeatRef.current = null;
    offlineBeatGridRef.current = null;
    beatFrameRef.current = createIdleBeatFrame();
    if (activePlayback.kind === "music") {
      podcastPlaybackStartedEpisodeRef.current = null;
      publishIdleBeatFrame();
      pendingPodcastResumeRef.current = null;
      pendingPodcastStartRef.current = null;
      setPodcastPlaybackStatus("idle");
    } else {
      if (podcastPlaybackStartedEpisodeRef.current !== podcastEpisodeId) {
        podcastPlaybackStartedEpisodeRef.current = null;
      }
      publishPodcastVisualizerReset();
      setPodcastPlaybackStatus("loading");
      const { position: startPosition, explicit: explicitStart } =
        resolvePodcastStartPosition(
          pendingPodcastStartRef.current,
          activePlayback.episode.episodeId,
          activePlayback.episode.savedProgressSeconds,
        );
      if (explicitStart) {
        pendingPodcastStartRef.current = null;
      }
      pendingPodcastResumeRef.current = {
        episodeId: activePlayback.episode.episodeId,
        position: startPosition,
        explicit: explicitStart,
      };
      setProgress(Math.max(0, startPosition));
    }
    if (activePlayback.kind === "music") {
      const pending = pendingMusicResumeRef.current;
      const position = adopting ? existing.currentTime : pending?.trackId === activePlayback.track.id ? pending.position : 0;
      musicPositionRef.current = { trackId: activePlayback.track.id, position };
      setProgress(position);
    }
    setDuration(
      activePlayback.kind === "podcast"
        ? Math.max(0, activePlayback.episode.durationSeconds ?? 0)
        : 0,
    );
    let sourceReleased = false;
    let media: Awaited<ReturnType<typeof openMusicMedia>> | undefined;
    let binding = 0;
    let preparing: Promise<void> | undefined;
    let renewing: Promise<void> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const currentBinding = () => !sourceReleased && activeAudioSourceKeyRef.current === sourceKey
      && committedSourceRef.current.key === sourceKey;
    const prepareMusicElement = (recoverRevokedLease = false) => {
      if (preparing) return preparing;
      if (activePlayback.kind !== "music" || !currentBinding()) return Promise.reject(new Error("Music source changed"));
      const bindingId = ++binding;
      if (media) {
        // Lease renewal is a discontinuity in the element, not a new listen.
        sampleMusicClock();
        const session=playbackSessionRef.current;
        if (session?.trackId === activePlayback.track.id) session.consuming=false;
      }
      media?.release();
      media = undefined;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      const authorize = async () => {
        // A formerly authorized lease can be revoked by a physical rename
        // before the scanner publishes its verified same-ID location. Retry
        // only that selected, still-intended source for a short bounded
        // interval, through the catalog gate, never an old pathname.
        const attempts = recoverRevokedLease ? 10 : 1;
        for (let attempt = 0; ; attempt++) {
          if (!currentBinding() || bindingId !== binding || (recoverRevokedLease && !musicPlaybackIntentRef.current)) {
            throw new Error("Music source changed");
          }
          try { return await openMusicMedia(activePlayback.track.id); }
          catch (error) {
            if (attempt + 1 >= attempts || !currentBinding() || bindingId !== binding || !musicPlaybackIntentRef.current) throw error;
            await new Promise(resolve => window.setTimeout(resolve, 200));
          }
        }
      };
      const pending = authorize().then(lease => {
        if (!currentBinding() || bindingId !== binding || (recoverRevokedLease && !musicPlaybackIntentRef.current)) {
          lease.release();
          throw new Error("Music source changed");
        }
        media = lease;
        audio.src = lease.url;
        audio.playbackRate = 1;
        audio.load();
      });
      preparing = pending;
      const done = () => { if (preparing === pending) preparing = undefined; };
      void pending.then(done, done);
      return pending;
    };
    const ensureMusic = () => {
      if (renewing) return renewing;
      const pending = (async () => {
        if (!currentBinding() || activePlayback.kind !== "music") throw new Error("Music source changed");
        if (preparing) return preparing;
        const old = media;
        if (old && await old.touch() && media === old) return;
        if (!currentBinding()) throw new Error("Music source changed");
        if (preparing) return preparing;
        // An idle native-protocol lease can expire during a long pause.
        // Reacquire by the same logical ID through the production source gate,
        // never by its old path; restore the paused position after metadata.
        const position=media && Number.isFinite(audio.currentTime) ? Math.max(0,audio.currentTime) : getMusicPosition();
        pendingMusicResumeRef.current = { trackId: activePlayback.track.id, position, continuity: true };
        await prepareMusicElement(Boolean(old));
      })();
      renewing = pending;
      const done = () => { if (renewing === pending) renewing = undefined; };
      void pending.then(done, done);
      return pending;
    };
    const recoverMusic = async () => {
      const old = media;
      const ownsError = () => currentBinding() && old && media === old && Boolean(audio.error)
        && audio.src === old.url && (!audio.currentSrc || audio.currentSrc === old.url);
      // Queued error notifications from the retired HTML element may arrive
      // while the new authorized binding is still pending. They do not own it.
      if (!ownsError() || !old) return true;
      const valid = await old.touch();
      if (!ownsError()) return true;
      if (valid) return false; // Genuine error on the current authorized decoder.
      if (!musicPlaybackIntentRef.current || renewing || preparing) return true;
      // The checked lease really expired or was revoked. Keep the Listen
      // suspended across any short pre-publication gap; the selected source
      // is reauthorized by ID and the normal failed-play path settles only
      // if the bounded recovery itself fails.
      // Remove the failed lease before the asynchronous play path so a second
      // error event cannot launch another recovery against the old URL.
      old.release();
      runPlayAttempt({ sourceKey, podcastEpisodeId: null });
      return true;
    };
    const bindElement = () => {
      audio.crossOrigin = "anonymous";
      if (activePlayback.kind === "podcast") {
        audio.src = sourceUrl!;
        audio.load();
        audio.playbackRate = podcastPlaybackRate;
        return;
      }
      mediaReadyRef.current = { key: sourceKey, ensure: ensureMusic, recover: recoverMusic, hasBoundMedia: () => currentBinding() && Boolean(media) && (!audio.currentSrc || audio.currentSrc === media?.url) };
      // A paused selection may not start playback immediately.
      void prepareMusicElement().catch(() => {});
      heartbeat ??= setInterval(() => {
        if (currentBinding() && media && !audio.paused && !audio.error) {
          const lease = media;
          void lease.touch().then(ok => {
            if (!ok && media === lease && currentBinding() && !audio.paused && musicPlaybackIntentRef.current) {
              runPlayAttempt({ sourceKey, podcastEpisodeId: null });
            }
          });
        }
      }, 60_000);
    };
    if (activePlayback.kind === "music" && nativeMusicAvailable() && !compatible) {
      const callbacks: ConstructorParameters<typeof NativePlayback>[4] = {
        loaded: nextDuration => {
          setDuration(nextDuration);
          return restorePosition(nextDuration) ?? 0;
        },
        time: (position, length) => live.current.handleTimeUpdate(position, length),
        ended: () => live.current.onEnded(),
        track: state => live.current.acceptNativeTrack(state),
        stopped: (position, length) => {
          musicPlaybackIntentRef.current = false;
          live.current.handleTimeUpdate(position, length);
          setIsPlaying(false);
        },
        failed: () => {
          if (source !== nativeRef.current) return;
          const position = getMusicPosition();
          const retry = beginPlayAttempt();
          retireNative();
          setIsPlaying(false);
          recordDiagnostic({ domain: "music", event: "native_fallback", outcome: "error" });
          pendingMusicResumeRef.current = { trackId: activePlayback.track.id, position };
          bindElement();
          if (musicPlaybackIntentRef.current) {
            runPlayAttempt({ sourceKey, podcastEpisodeId: null, playAttempt: retry });
          }
        },
      };
      const source = adopting ? existing : new NativePlayback(activePlayback.track.id, activeQueueEntryId, volume,
        releaseRef.current, callbacks, persistenceReadyRef.current ? nativeProgram() : undefined, connection, beforeNativeLoad);
      if (connection) {
        connectionRef.current = null;
        setDuration(source.duration);
      }
      if (adopting) {
        source.rebind(callbacks);
        setDuration(source.duration);
      }
      nativeRef.current = source;
      audio.pause();
      if (audio.hasAttribute("src")) {
        audio.removeAttribute("src");
        audio.load();
      }
    } else {
      bindElement();
    }
    const releaseSource = () => {
      const relocated = activePlayback.kind === "music"
        && committedSourceRef.current.trackId === activePlayback.track.id
        && committedSourceRef.current.entryId === activeQueueEntryId
        && committedSourceRef.current.key !== sourceKey;
      const continuingNative = relocated && nativeRef.current?.id === committedSourceRef.current.trackId && nativeRef.current?.entryId === activeQueueEntryId
        && nativeRef.current?.hasBoundSource === true;
      // A compatibility lease is revoked by a scan when its location changes.
      // Preserve the paused/playing bookmark from the old source before
      // dropping it; never use a reset element clock during another move in
      // flight. The same Listen is suspended until the newly checked source
      // actually plays. A native controller already owns the verified open
      // object and can continue the same Listen without a false close/start.
      if (activePlayback.kind === "music") {
        const pending = pendingMusicResumeRef.current;
        if (relocated && !continuingNative) {
          if (pending?.trackId !== activePlayback.track.id) {
            sampleMusicClock();
            const position = media && Number.isFinite(audio.currentTime)
              ? Math.max(0, audio.currentTime) : getMusicPosition();
            pendingMusicResumeRef.current = { trackId: activePlayback.track.id, position, continuity: true };
            musicPositionRef.current = pendingMusicResumeRef.current;
          }
          const session = playbackSessionRef.current;
          if (session?.trackId === activePlayback.track.id) session.consuming = false;
        } else {
          sampleMusicClock();
        }
      }
      sourceReleased = true;
      media?.release();
      media = undefined;
      if (heartbeat !== undefined) clearInterval(heartbeat);
      if (mediaReadyRef.current?.key === sourceKey) mediaReadyRef.current = null;
      // A controller transition already owns the next source before React
      // cleans up the previous track's UI. Never close that new source here.
      if (!continuingNative && (activePlayback.kind !== "music" || (nativeRef.current?.id === activePlayback.track.id && nativeRef.current?.entryId === activeQueueEntryId))) retireNative();
      cancelSourceRequest();
    };

    if ((adopting && !compatible) || connection) {
      const playing = nativeRef.current?.paused === false;
      setIsPlaying(playing);
      if (playing && activePlayback.kind === "music") {
        analysisSourceRef.current = sourceKey;
        void audioEngineRef.current?.preAnalyzeBeatGrid(activePlayback.track);
      }
      return releaseSource;
    }

    const shouldAutoplay = activePlayback.kind === "music" ? musicPlaybackIntentRef.current : podcastPlaybackIntentRef.current;
    if (!shouldAutoplay) {
      setIsPlaying(false);
      if (activePlayback.kind === "podcast") setPodcastPlaybackStatus("paused");
      return releaseSource;
    }

    runPlayAttempt({
      sourceKey,
      podcastEpisodeId,
      playAttempt,
      resumeGraph: resumeAudioGraph,
    });
    return releaseSource;
  }, [activePlaybackSourceKey, unavailableMusicTrackId]);

  function stopPodcastForMusic() {
    flushPodcastProgress();
    podcastPlaybackIntentRef.current = false;
    beginPlayAttempt();
    audioRef.current?.pause();
    cancelPendingQueueConsume();
    clearActivePodcast();
  }

  function playTrack(track: Track, sourceTracks = tracks) {
    clearSmartDjSession();
    const selected = replaceQueue(sourceTracks.map(item => item.id), track.id);
    selectMusicTrack(track, selected);
  }

  function playQueueTrack(entry: QueueEntry) {
    const found = playbackQueueEntries.find(item => item.entryId === entry.entryId && item.trackId === entry.trackId);
    const track = tracks.find(item => item.id === found?.trackId);
    if (!found || !track) return;
    // A legacy unknown shuffle order becomes real only on explicit user navigation.
    if (shuffle && !fullShuffleOrder) setShuffleOrder(createShuffleOrder(queueEntries.map(item => item.entryId), found.entryId));
    selectMusicTrack(track, found.entryId);
  }

  function selectMusicTrack(track: Track, entryId: string | null) {
    musicPlaybackIntentRef.current = true;
    pendingMusicResumeRef.current = null;
    cancelPodcastSessionRestore();
    if (activePodcastEpisode) {
      stopPodcastForMusic();
      setActiveTrackId(track.id);
      setActiveQueueEntryId(entryId);
      return;
    }
    recordMusicDeparture("replaced");
    if (track.id === activeTrackId && entryId === activeQueueEntryId) restartCurrentPlayback();
    else {
      beginPlayAttempt();
      setActiveTrackId(track.id);
      setActiveQueueEntryId(entryId);
    }
  }

  function smartDjContext(): SmartDjContext {
    const context: SmartDjContext = getSmartDjContext?.() ?? {
      tracks,
      activity: trackActivityRef.current,
      favoriteTrackIds: new Set<string>(),
    };
    return { ...context, featureVectors: context.featureVectors ?? smartDjVectors.current };
  }

  // The native worker fills the database independently. Only an actual radio
  // session needs the complete candidate vectors in the WebView.
  async function readRadioFeatures() {
    if (!persistenceReadyRef.current) return undefined;
    try {
      return await musicListTrackFeatures();
    } catch (error) {
      if (import.meta.env.DEV) console.warn("[smartdj] features unavailable", error);
      return undefined;
    }
  }

  useEffect(() => {
    if (!restored || !persistenceReady || !podcastSessionHydrated || !tracks.length || !getSmartDjContext) {
      smartDjVectors.current = undefined;
      if (!tracks.length) smartDjSessionRef.current = null;
      return () => { ++radioRequest.current; };
    }
    const request = ++radioRequest.current;
    const attempt = audioPlayAttemptRef.current;
    const current = () => request === radioRequest.current && attempt === audioPlayAttemptRef.current;
    let cancelRefresh: (() => void) | undefined;
    if (smartDjSessionRef.current?.status === "playing") {
      cancelRefresh = scheduleBackgroundTask(() => {
        void readRadioFeatures().then(vectors => {
          if (request === radioRequest.current) smartDjVectors.current = vectors;
        });
      });
    } else if (!radioRestoreSuppressed) {
      // An outstanding stop must settle before hydration reads the durable
      // active pointer again (e.g. library membership changed meanwhile).
      void radioPersistence.then(() => current() && !radioRestoreSuppressed ? musicGetRadioSession() : null).then(async record => {
        if (!current() || record?.status !== "playing") return;
        const vectors = await readRadioFeatures();
        if (!current()) return;
        smartDjVectors.current = vectors;
        if (!restoreSmartDjSession(record)) smartDjVectors.current = undefined;
      }).catch(error => {
        if (import.meta.env.DEV) console.warn("[smartdj] resume failed", error);
      });
    }
    return () => {
      ++radioRequest.current;
      cancelRefresh?.();
    };
  }, [restored, persistenceReady, podcastSessionHydrated, tracks.length]);

  function applySmartDjSession(session: SmartDjSession, options?: { restart?: boolean; notice?: string }) {
    const materialized = materializeSmartDjQueue(session, smartDjContext());
    smartDjSessionRef.current = materialized.session;
    if (materialized.tracks.length === 0) {
      smartDjSessionRef.current = {
        ...materialized.session,
        status: "exhausted",
      };
      smartDjVectors.current = undefined;
      persistSmartDjSession(smartDjSessionRef.current);
      showActionNotice("SmartDJ 已播完当前可推荐歌曲");
      return;
    }
    radioRestoreSuppressed = false;
    if (options?.restart !== false) {
      playTracks(materialized.tracks, { preserveSmartDj: true });
    } else {
      const next = reconcileQueueEntries(queueInsertionRef.current.entries, materialized.tracks.map(track => track.id));
      setQueueEntries(next);
      if (shuffle) setShuffleOrder(next.map(entry => entry.entryId));
    }
    persistSmartDjSession(materialized.session);
    if (options?.notice) showActionNotice(options.notice);
  }

  async function startSmartDj(seed: SmartDjSeed) {
    if (seed.tracks.length === 0) {
      showActionNotice("没有可用于 SmartDJ 的歌曲");
      return;
    }
    cancelPodcastSessionRestore();
    const request = ++radioRequest.current;
    const attempt = audioPlayAttemptRef.current;
    const vectors = await readRadioFeatures();
    if (request !== radioRequest.current || attempt !== audioPlayAttemptRef.current) return;
    smartDjVectors.current = vectors;
    if (activePodcastEpisode) stopPodcastForMusic();
    // Disable shuffle/repeat semantics that fight radio continuation.
    if (shuffle) setShuffle(false);
    if (repeat !== "off") setRepeat("off");
    const session = createSmartDjSession(seed);
    applySmartDjSession(session, {
      restart: true,
      notice: `已开始 SmartDJ：${seed.label}`,
    });
  }

  function dislikeSmartDjTrack() {
    const session = smartDjSessionRef.current;
    if (!session || !activeTrackId) {
      showActionNotice("当前不在 SmartDJ");
      return;
    }
    // Soft-ban current and jump next.
    const nextSession = noteSmartDjSkip(session, activeTrackId, smartDjContext(), { ban: true });
    smartDjSessionRef.current = nextSession;
    persistSmartDjSession(nextSession);
    showActionNotice("已从 SmartDJ 减少类似歌曲");
    move(1, "user");
  }

  function clearSmartDjSession(options?: { persistStop?: boolean }) {
    ++radioRequest.current;
    // A failed persistent stop must not resurrect the old program on the
    // next library refresh. Only an intentional new radio permits restore.
    radioRestoreSuppressed = true;
    smartDjVectors.current = undefined;
    const current = smartDjSessionRef.current;
    smartDjSessionRef.current = null;
    if (current) nativeRef.current?.configure(nativeProgram());
    if (persistenceReadyRef.current && options?.persistStop !== false) {
      const id = current?.id ?? null;
      queueRadioPersistence(() => musicStopRadioSession(id), "stop session");
    }
  }

  function queueRadioPersistence(write: () => Promise<unknown>, action: string) {
    // Both commands modify the same durable active-session pointer. Preserve
    // user-intent ordering even when a previous native IPC completes late.
    radioPersistence = radioPersistence.then(async () => { await write(); }).catch(error => {
      if (import.meta.env.DEV) console.warn(`[smartdj] ${action} failed`, error);
    });
  }

  function persistSmartDjSession(session: SmartDjSession | null) {
    if (!session || !persistenceReadyRef.current) return;
    const payload = toRadioSessionUpsert(session);
    queueRadioPersistence(() => musicUpsertRadioSession(payload), "persist session");
  }

  function restoreSmartDjSession(record: PersistedSmartDjSession) {
    const restoredSession = fromPersistedSmartDjSession(record, tracks);
    if (!restoredSession) {
      showActionNotice("无法恢复 SmartDJ 会话");
      return false;
    }
    if (shuffle) setShuffle(false);
    if (repeat !== "off") setRepeat("off");
    const materialized = materializeSmartDjQueue(restoredSession, smartDjContext());
    smartDjSessionRef.current = materialized.session;
    if (materialized.tracks.length === 0) {
      showActionNotice("SmartDJ 会话没有可继续的歌曲");
      return false;
    }
    // Restoring radio state must not take over a restored podcast or start sound.
    setQueueEntries(current => reconcileQueueEntries(current, materialized.tracks.map(track => track.id)));
    persistSmartDjSession(materialized.session);
    showActionNotice(`已恢复 SmartDJ：${materialized.session.seed.label}`);
    return true;
  }

  function maintainSmartDjAfterMove(reason: "user" | "ended", skippedTrackId: string | null, cursor = activeTrackId) {
    const session = smartDjSessionRef.current;
    if (!session || session.status === "stopped") return;
    const context = smartDjContext();
    let nextSession = session;
    if (reason === "user" && skippedTrackId) {
      nextSession = noteSmartDjSkip(session, skippedTrackId, context, { ban: true });
    } else if (skippedTrackId) {
      nextSession = noteSmartDjSkip(session, skippedTrackId, context, { ban: false });
    }
    nextSession = syncSmartDjSessionWithQueue(
      nextSession,
      queue.length > 0 ? queue : playbackQueueIds,
      cursor,
      context,
    );
    // Append only newly suggested upcoming tracks, keep current queue head stable.
    const trackMap = new Map(context.tracks.map((track) => [track.id, track]));
    const upcoming = nextSession.queuedIds.filter((id) => id !== cursor);
    setQueueEntries((current) => {
      const base = current.length > 0 ? current.map(entry => entry.trackId) : playbackQueueIds;
      const activeIndex = cursor ? base.indexOf(cursor) : -1;
      const head = activeIndex >= 0 ? base.slice(0, activeIndex + 1) : base;
      const merged = [...head];
      for (const id of upcoming) {
        if (!merged.includes(id) && trackMap.has(id)) merged.push(id);
      }
      return reconcileQueueEntries(current, merged);
    });
    smartDjSessionRef.current = nextSession;
    persistSmartDjSession(nextSession);
    if (nextSession.status === "exhausted") {
      showActionNotice("SmartDJ 可推荐歌曲已接近播完");
    }
  }

  function playTracks(targetTracks: Track[], options?: { preserveSmartDj?: boolean }) {
    if (!targetTracks.length) return;
    if (!options?.preserveSmartDj) clearSmartDjSession();
    const selected = replaceQueue(targetTracks.map(track => track.id), targetTracks[0].id);
    selectMusicTrack(targetTracks[0], selected);
  }

  function appendToQueue(targetTracks: Track[], mode: QueueInsertMode = queueInsertMode) {
    if (!targetTracks.length) return;
    const plan = planQueueEntryInsertion({
      entries: queueInsertionRef.current.entries, order: queueInsertionRef.current.order ?? (shuffle
        ? createShuffleOrder(queueInsertionRef.current.entries.map(entry => entry.entryId), activeQueueEntryId) : null),
      availableTrackIds: libraryIds, activeEntryId: activeQueueEntryId, shuffle,
      trackIds: targetTracks.map(track => track.id), mode,
    });
    if (!plan.changed) {
      showActionNotice("队列未改变");
      return;
    }
    queueInsertionRef.current = { entries: plan.entries, order: plan.order };
    setQueueEntries(plan.entries);
    if (shuffle) setShuffleOrder(plan.order);
    showActionNotice(mode === "play_next"
      ? "已调整下一首播放顺序"
      : `添加了 ${plan.added} 首歌曲到正在播放`);
  }

  function playNext(targetTracks: Track[]) {
    appendToQueue(targetTracks, "play_next");
  }

  function updatePlaybackBehavior(patch: Partial<PlaybackBehaviorSettings>) {
    const next = patchPlaybackBehaviorSettings(patch);
    setQueueInsertMode(next.queueInsertMode);
    setAdaptivePrevious(next.adaptivePrevious);
    setCloseToTray(next.closeToTray);
  }

  function applyActivityFromServer(trackId: string, activity: ReturnType<typeof createTrackActivity>) {
    setTrackActivity((current) => {
      const next = {
        ...current,
        [trackId]: createTrackActivity(activity),
      };
      trackActivityRef.current = next;
      return next;
    });
  }

  function finalizeSession(
    session: PlaybackSession,
    outcome: "completed" | "skipped" | "replaced" | "stopped" | "error",
  ) {
    if (session.finalized) return;
    session.finalized = true;
    session.consuming = false;
    const durationMs = Math.round((session.durationHint ?? duration ?? 0) * 1000);
    const persisted = persistedMusicSessionIdsRef.current.delete(session.sessionId);
    if (!persistenceReadyRef.current || !persisted) return;
    return musicSessionEnd({
      sessionId: session.sessionId,
      trackId: session.trackId,
      startPositionMs: Math.round(session.startPosition * 1000),
      endPositionMs: Math.round(session.clockPosition * 1000),
      durationMs: durationMs > 0 ? durationMs : undefined,
      listenedMs: Math.round(session.listenedMs),
      outcome,
      source: session.source,
      maxProgressMs: Math.round(session.maxProgress * 1000),
    }).then((result) => {
      applyActivityFromServer(result.trackId, {
        addedAt: result.activity.addedAt,
        playCount: result.activity.playCount,
        completedCount: result.activity.completedCount,
        skipCount: result.activity.skipCount,
        lastPlayedAt: result.activity.lastPlayedAt,
        lastSkippedAt: result.activity.lastSkippedAt,
      });
      if (playbackSessionRef.current?.sessionId === session.sessionId) {
        playbackSessionRef.current.countedPlay = result.countedPlay;
        playbackSessionRef.current.countedComplete = result.countedComplete;
      }
    }).catch((error) => {
      if (import.meta.env.DEV) console.warn("[stats] session end failed", error);
      if (outcome === "stopped") throw error;
    });
  }

  // The actual media clock, not time spent waiting on the UI or decoder,
  // provides the consumption evidence. Seeks update position without credit.
  function observeMusicClock(session: PlaybackSession, position: number, discontinuity = false) {
    if (session.finalized || !Number.isFinite(position)) return;
    position = Math.max(0, position);
    if (session.consuming && !discontinuity) {
      session.listenedMs += Math.max(0, position - session.clockPosition) * 1000;
    }
    session.clockPosition = position;
    session.maxProgress = Math.max(session.maxProgress, position);
  }

  function sampleMusicClock(discontinuity = false) {
    const session = playbackSessionRef.current;
    const media = currentMedia();
    if (!session || session.trackId !== activeTrackId || session.finalized || !media ||
        activePodcastEpisodeRef.current || nativeRef.current?.managed) return;
    observeMusicClock(session, media.currentTime, discontinuity ||
      (media === audioRef.current && Boolean(audioRef.current?.seeking)));
  }

  function markCompletedPlayback() {
    const session = playbackSessionRef.current;
    if (!session || session.finalized) return;
    sampleMusicClock();
    finalizeSession(session, "completed");
  }

  function recordMusicDeparture(outcome: "skipped" | "replaced") {
    const session = playbackSessionRef.current;
    if (!session || session.finalized) return;
    sampleMusicClock();
    finalizeSession(session, outcome);
  }

  function handleTimeUpdate(currentTime: number, trackDuration: number) {
    const podcastEpisode = activePodcastEpisodeRef.current;
    if (podcastEpisode) {
      const pending = pendingPodcastResumeRef.current;
      if (pending?.episodeId === podcastEpisode.episodeId) {
        setProgress(Math.max(0, pending.position));
        return;
      }
      setProgress(currentTime);
      if(podcast.handlePodcastClock?.(currentTime,trackDuration)){setProgress(trackDuration);return;}
      persistPodcastProgress(currentTime, trackDuration);
      return;
    }
    if (!activeTrack || pendingMusicResumeRef.current?.trackId === activeTrackId) return;
    if (activeTrackId) musicPositionRef.current = { trackId: activeTrackId, position: Math.max(0, currentTime) };
    setProgress(currentTime);
    const session = playbackSessionRef.current;
    if (!session || session.trackId !== activeTrackId || session.finalized) return;
    if (nativeRef.current?.managed) return; // Native owns this listen.
    observeMusicClock(session, currentTime, !nativeRef.current && Boolean(audioRef.current?.seeking));
    session.durationHint = trackDuration > 0 ? trackDuration : session.durationHint;
  }

  function move(delta: 1 | -1, reason: "user" | "ended" = "user"): QueueEntryMoveResult | undefined {
    cancelPodcastSessionRestore();
    if (activePodcastEpisode) return { kind: "boundary" };
    if (!playbackQueueEntries.length) return { kind: "empty" };
    if (nativeRef.current?.managed && reason === "user") {
      musicPlaybackIntentRef.current = true;
      nativeRef.current.advance(delta === 1 ? "next" : "previous");
      return;
    }
    if (delta === -1 && reason === "user") {
      const currentTime = currentMedia()?.currentTime ?? positionSource.read();
      const entry = playbackQueueEntries.find(item => item.entryId === activeQueueEntryId);
      if (resolvePreviousAction(currentTime, adaptivePrevious) === "restart" && entry && activeTrack) {
        restartCurrentPlayback();
        return { kind: "restart", entry };
      }
    }
    let order = fullShuffleOrder;
    if (shuffle && !order) {
      order = createShuffleOrder(queueEntries.map(entry => entry.entryId), activeQueueEntryId);
      setShuffleOrder(order);
    }
    let playbackOrder = playableQueueEntries(queueEntries, order, libraryIds);
    const activeIndex = playbackOrder.findIndex(entry => entry.entryId === activeQueueEntryId);
    if (shuffle && repeat === "all" && delta === 1 && activeIndex === playbackOrder.length - 1 && playbackOrder.length > 1) {
      order = createShuffleOrder(queueEntries.map(entry => entry.entryId), activeQueueEntryId);
      setShuffleOrder(order);
      playbackOrder = playableQueueEntries(queueEntries, order, libraryIds);
    }

    const skippedTrackId = delta === 1 ? activeTrackId : null;
    const result = resolveQueueEntryMove(playbackOrder, activeQueueEntryId, delta, repeat);
    if (reason === "user" && (result.kind === "move" || result.kind === "restart")) {
      recordMusicDeparture(delta === 1 ? "skipped" : "replaced");
    }
    if (result.kind === "restart") restartCurrentPlayback();
    if (result.kind === "move") {
      musicPlaybackIntentRef.current = true;
      pendingMusicResumeRef.current = null;
      beginPlayAttempt();
      setActiveTrackId(result.entry.trackId);
      setActiveQueueEntryId(result.entry.entryId);
    }
    const radioId = smartDjSessionRef.current?.id;
    const radioGeneration = radioRequest.current;
    if (radioId && (result.kind === "move" || result.kind === "boundary" || result.kind === "empty")) {
      const cursor = result.kind === "move" ? result.entry.trackId : activeTrackId;
      window.setTimeout(() => {
        if (radioGeneration === radioRequest.current && smartDjSessionRef.current?.id === radioId) {
          maintainSmartDjAfterMove(reason, skippedTrackId, cursor);
        }
      }, 0);
    }
    return result;
  }

  function onEnded() {
    if (activePodcastEpisodeRef.current) {
      setIsPlaying(false);
      handleEpisodeEnded(audioRef.current?.duration ?? 0);
      return;
    }
    if (!activeTrack) return; // A stale ended event cannot advance an unavailable selection.
    markCompletedPlayback();
    if (repeat === "one" && currentMedia()) {
      restartCurrentPlayback();
      return;
    }

    const result = move(1, "ended");
    if (result?.kind === "boundary" || result?.kind === "empty") {
      musicPlaybackIntentRef.current = false;
      setIsPlaying(false);
    }
  }

  function seek(value: number) {
    const media = currentMedia();
    if (!media || !Number.isFinite(value) || (!activePodcastEpisodeRef.current && !activeTrack)) return;
    value = Math.max(0, Number.isFinite(media.duration) && media.duration > 0 ? Math.min(media.duration, value) : value);
    podcast.cancelPendingPodcastAutofill();
    const podcastEpisode = activePodcastEpisodeRef.current;
    if (!podcastEpisode && activeTrackId) {
      pendingMusicResumeRef.current = null;
      musicPositionRef.current = { trackId: activeTrackId, position: Math.max(0, value) };
    }
    if (podcastEpisode) resumePodcastProgressWrites(podcastEpisode.episodeId);
    if (pendingPodcastResumeRef.current?.episodeId === podcastEpisode?.episodeId) {
      pendingPodcastResumeRef.current = null;
    }
    if (!podcastEpisode) sampleMusicClock();
    media.currentTime = value;
    if (!podcastEpisode) sampleMusicClock(true);
    setProgress(value);
    if (activePodcastEpisodeRef.current) {
      persistPodcastProgress(value, media.duration, true);
    }
  }

  function restorePosition(nextDuration: number) {
    if (!activeTrack || pendingMusicResumeRef.current?.trackId !== activeTrackId) return null;
    const resume = pendingMusicResumeRef.current;
    pendingMusicResumeRef.current = null;
    const position = resume.continuity
      ? Math.min(Math.max(0, nextDuration), Math.max(0, resume.position))
      : nextDuration > 0 && resume.position < nextDuration - 1 ? Math.max(0, resume.position) : 0;
    if (activeTrackId) musicPositionRef.current = { trackId: activeTrackId, position };
    setProgress(position);
    return position;
  }

  function handleLoadedMetadata(audio: HTMLAudioElement) {
    recordDiagnostic({ domain: activePodcastEpisodeRef.current ? "podcast" : "music", event: "metadata_ready" });
    const nextDuration = Number.isFinite(audio.duration) ? Math.max(0, audio.duration) : 0;
    setDuration(nextDuration);
    audio.playbackRate=activePodcastEpisodeRef.current?podcastPlaybackRate:1;
    const pending = pendingPodcastResumeRef.current;
    const episode = activePodcastEpisodeRef.current;
    if (!episode) {
      // A queued metadata event from a revoked element must not consume a
      // relocation bookmark while the new source is still being authorized.
      if (mediaReadyRef.current && !mediaReadyRef.current.hasBoundMedia()) return;
      const position = restorePosition(nextDuration);
      if (position !== null) audio.currentTime = position;
      return;
    }
    if (!pending || !episode || pending.episodeId !== episode.episodeId) return;
    pendingPodcastResumeRef.current = null;
    const restoredPosition = resolvePodcastResumePosition(pending, episode, nextDuration);
    const resumePosition = podcast.resolvePodcastIntro?.(restoredPosition,nextDuration,Boolean(pending.explicit)) ?? restoredPosition;
    if (resumePosition > 0) audio.currentTime = resumePosition;
    setProgress(resumePosition);
  }

  function handleAudioSeeking() {
    sampleMusicClock(true);
  }

  function handleAudioPause() {
    if (nativeRef.current) return;
    if (!activePodcastEpisodeRef.current) {
      sampleMusicClock();
      const session = playbackSessionRef.current;
      if (session) session.consuming = false;
    }
    setIsPlaying(false);
    if (activePodcastEpisodeRef.current) {
      setPodcastPlaybackStatus(
        audioRef.current?.error ? "error" : podcastStatusForPause(podcastPlaybackIntentRef.current),
      );
    }
  }

  function handleAudioError() {
    if (nativeRef.current) return;
    const pending=mediaReadyRef.current;
    const currentKey=activeAudioSourceKeyRef.current;
    if (!activePodcastEpisodeRef.current) {
      if (pending && pending.key===currentKey) {
        void pending.recover().then(recovered => {
          if (!recovered && mediaReadyRef.current===pending && activeAudioSourceKeyRef.current===currentKey) reportAudioError();
        });
      }
      return;
    }
    reportAudioError();
  }

  function reportAudioError() {
    musicPlaybackIntentRef.current = false;
    recordDiagnostic({ domain: activePodcastEpisodeRef.current ? "podcast" : "music", event: "media_error", outcome: "error", code: audioRef.current?.error?.code });
    if (!activePodcastEpisodeRef.current) {
      sampleMusicClock();
      const session = playbackSessionRef.current;
      if (session) finalizeSession(session, "error");
    }
    if (!activePodcastEpisodeRef.current) showActionNotice("音乐播放失败，请检查文件是否可用后重试");
    setIsPlaying(false);
    if (activePodcastEpisodeRef.current) {
      setPodcastPlaybackStatus("error");
      showActionNotice("播放失败，请检查网络或重新下载");
    }
  }

  function handleAudioLoadStart() {
    if (activePodcastEpisodeRef.current) setPodcastPlaybackStatus(audioRef.current?.error ? "error" : "loading");
  }

  function handleAudioWaiting() {
    if (activePodcastEpisodeRef.current) {
      setPodcastPlaybackStatus(
        audioRef.current?.error ? "error" : podcastStatusForWaiting(podcastPlaybackIntentRef.current),
      );
    }
  }

  function handleAudioCanPlay() {
    if (!activePodcastEpisodeRef.current) return;
    setPodcastPlaybackStatus(
      audioRef.current?.error ? "error" : podcastStatusForCanPlay(
        podcastPlaybackIntentRef.current,
        Boolean(audioRef.current?.paused),
      ),
    );
  }

  function togglePlay() {
    podcast.cancelPendingPodcastAutofill();
    const audio = currentMedia();
    if(audio && activePodcastEpisodeRef.current && podcast.podcastPreferencesReady===false) {
      podcastPlaybackIntentRef.current=!podcastPlaybackIntentRef.current;
      beginPlayAttempt();audio.pause();setIsPlaying(false);
      setPodcastPlaybackStatus(podcastPlaybackIntentRef.current?"loading":"paused");return;
    }
    if (!activePlayback && activeTrackId && !activePodcastEpisodeRef.current) {
      showActionNotice("当前歌曲暂不可用，请恢复文件或选择其他歌曲");
      return;
    }
    if (!audio || !activePlayback) return;

    if (audio.paused) {
      if (activePodcastEpisodeRef.current) {
        resumePodcastProgressWrites(activePodcastEpisodeRef.current.episodeId);
      }

      const sourceKey = activeAudioSourceKeyRef.current;
      const playAttempt = audioPlayAttemptRef.current + 1;
      audioPlayAttemptRef.current = playAttempt;
      const podcastEpisodeId = activePodcastEpisodeRef.current?.episodeId ?? null;
      if (podcastEpisodeId) podcastPlaybackIntentRef.current = true;
      else {
        musicPlaybackIntentRef.current = true;
        if (shuffle && !fullShuffleOrder && !nativeRef.current?.expectsManaged) {
          setShuffleOrder(createShuffleOrder(queueEntries.map(entry => entry.entryId), activeQueueEntryId));
        }
      }
      runPlayAttempt({ sourceKey, podcastEpisodeId, playAttempt });
    } else {
      pausePlayback();
    }
  }

  function pausePlayback() {
    podcast.cancelPendingPodcastAutofill();
    void flushPodcastProgress();
    podcastPlaybackIntentRef.current = false; musicPlaybackIntentRef.current = false;
    sampleMusicClock();
    const musicSession = playbackSessionRef.current;
    if (musicSession) musicSession.consuming = false;
    beginPlayAttempt(); currentMedia()?.pause(); setIsPlaying(false);
    if (activePodcastEpisodeRef.current) setPodcastPlaybackStatus("paused");
  }

  function retryPodcastPlayback() {
    const audio = audioRef.current;
    const episode = activePodcastEpisodeRef.current;
    if (!audio || !episode) return;
    resumePodcastProgressWrites(episode.episodeId);
    const currentPosition = Number.isFinite(audio.currentTime)
      ? Math.max(0, audio.currentTime)
      : 0;
    const resumePosition = currentPosition > 0 ? currentPosition : positionSource.read();
    const sourceKey = activeAudioSourceKeyRef.current;
    const playAttempt = audioPlayAttemptRef.current + 1;
    audioPlayAttemptRef.current = playAttempt;
    persistPodcastProgress(resumePosition, audio.duration, true);
    pendingPodcastResumeRef.current = {
      episodeId: episode.episodeId,
      position: resumePosition,
      explicit: true,
    };
    podcastPlaybackIntentRef.current = true;
    setPodcastPlaybackStatus("loading");
    audio.load();
    audio.playbackRate = podcast.podcastPlaybackRate;
    runPlayAttempt({
      sourceKey,
      podcastEpisodeId: episode.episodeId,
      playAttempt,
    });
  }

  usePodcastRecovery({ audioRef, episodeId: activePodcastEpisode?.episodeId ?? null,
    remote: Boolean(activePodcastEpisode && !activePodcastEpisode.localPath),
    hasIntent: () => podcastPlaybackIntentRef.current && podcast.podcastPreferencesReady !== false && podcastAudioEpisodeRef.current === activePodcastEpisodeRef.current?.episodeId,
    generation: () => audioPlayAttemptRef.current,
    expireSleep: () => podcast.expireSleepTimer?.() ?? false,
    retry: retryPodcastPlayback,
    resumeGraph: () => { void audioEngineRef.current?.resumeAudioGraph(); },
    pauseForDevice: () => { pausePlayback(); showActionNotice("音频输出设备变化，已暂停，请确认后继续播放"); },
  });

  function restartCurrentPlayback() {
    const audio = currentMedia();
    if (!audio || activePodcastEpisode || !activeTrack) return;
    musicPlaybackIntentRef.current = true;
    pendingMusicResumeRef.current = null;
    if (nativeRef.current?.managed) {
      nativeRef.current.advance("restart");
      return;
    }
    sampleMusicClock();
    musicPositionRef.current = { trackId: activeTrack.id, position: 0 };
    audio.currentTime = 0;
    setProgress(0);
    const previous = playbackSessionRef.current;
    if (previous && !previous.finalized) finalizeSession(previous, "replaced");
    runPlayAttempt({ sourceKey: activeAudioSourceKeyRef.current, podcastEpisodeId: null, restart: true });
  }

  function restoreMusicPosition(trackId: string | null, position: number) {
    const restored = trackId ? { trackId, position: Number.isFinite(position) ? Math.max(0, position) : 0 } : null;
    pendingMusicResumeRef.current = restored;
    musicPositionRef.current = restored;
  }

  function restoreNative(connection: NativeConnection, durableQueue?: QueueEntry[]) {
    const { state, queueEntries: connectedEntries, repeat, adaptivePrevious } = connection;
    const order = state.change?.shuffled;
    connectionRef.current = connection;
    musicPlaybackIntentRef.current = state.playing || state.event === "fallback";
    pendingMusicResumeRef.current = null;
    musicPositionRef.current = { trackId: state.id, position: state.position };
    setActiveTrackId(state.id);
    setActiveQueueEntryId(state.activeQueueEntryId ?? null);
    setQueueEntries(connectedEntries ?? durableQueue ?? []);
    setPlayHistory(state.change?.history ?? []);
    restoreQueueOrder(connection.shuffleEnabled ?? Boolean(order), order ?? null);
    setRepeat(repeat);
    setAdaptivePrevious(adaptivePrevious);
    setVolume(state.volume ?? 0.8);
    setProgress(state.position);
    setDuration(state.duration);
    setIsPlaying(state.playing);
  }

  function getMusicPosition() {
    return musicPositionRef.current?.trackId === activeTrackId ? musicPositionRef.current.position : 0;
  }

  async function finishWindowPlayback() {
    if (nativeRef.current?.managed) return;
    const episode = activePodcastEpisodeRef.current;
    const session = playbackSessionRef.current;
    const audio = audioRef.current;
    if (!episode && activeTrack && session && !session.finalized && session.trackId === activeTrackId &&
        audio && audio.readyState >= 1 && Number.isFinite(audio.currentTime)) {
      sampleMusicClock();
      musicPositionRef.current = { trackId: session.trackId, position: audio.currentTime };
    }
    beginPlayAttempt();
    audio?.pause();
    if (episode) await flushPodcastProgress();
    else if (session) await finalizeSession(session, "stopped");
  }

  return {
    finishWindowPlayback,
    awaitNativeRelease,
    nativeRef,
    currentMedia,
    isPlaying,
    setIsPlaying,
    progress,
    positionSource,
    setProgress,
    duration,
    setDuration,
    volume,
    setVolume,
    shuffle,
    setShuffle,
    repeat,
    setRepeat,
    activeTrack,
    activePlayback,
    activePlaybackSourceKey,
    playbackQueueIds,
    playbackQueueEntries,
    fullShuffleOrder,
    restoreQueueOrder,
    canMovePrevious,
    canMoveNext,
    playTrack,
    playQueueTrack,
    playTracks,
    appendToQueue,
    playNext,
    startSmartDj,
    clearSmartDjSession,
    restoreMusicPosition,
    restoreNative,
    getMusicPosition,
    dislikeSmartDjTrack,
    getIsSmartDjActive: () => Boolean(smartDjSessionRef.current && smartDjSessionRef.current.status === "playing"),
    queueInsertMode,
    adaptivePrevious,
    closeToTray,
    updatePlaybackBehavior,
    handleTimeUpdate,
    move,
    onEnded,
    seek,
    handleLoadedMetadata,
    handleAudioPause,
    handleAudioSeeking,
    handleAudioError,
    handleAudioLoadStart,
    handleAudioWaiting,
    handleAudioCanPlay,
    togglePlay,
    pausePlayback,
    retryPodcastPlayback,
    armPodcastPlay,
    clearPlaybackIntent,
    setPlaybackIntent,
    clearPendingPodcastStart,
    peekPendingResumePosition,
    hasEpisodeStartedOnDevice,
  };
}
