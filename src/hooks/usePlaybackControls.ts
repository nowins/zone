import { cancelPodcastNetworkRequest, newPodcastNetworkRequestId, podcastProtocolRequestUrl } from "../utils/podcastNetwork.js";
import { recordDiagnostic } from "../utils/diagnostics";
import { NativePlayback, nativeMusicAvailable, type NativeConnection, type NativeRelease, type Status } from "./nativePlayback";
import { usePodcastRecovery } from "./usePodcastRecovery";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { uniqueIds } from "../utils/music";
import { createIdleBeatFrame } from "../utils/beatAnalysis";
import {
  createShuffleOrder,
  haveSameQueueItems,
  planQueueInsertion,
  playbackSourceKey,
  reconcileActiveTrack,
  projectPlayableQueue,
  resolvePreviousAction,
  resolveQueueMove,
  type QueueInsertMode,
  type QueueMoveResult,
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
  setTrackActivity: React.Dispatch<React.SetStateAction<TrackActivityMap>>;
  getSmartDjContext?: () => SmartDjContext;
  activeTrackId: string | null;
  setActiveTrackId: React.Dispatch<React.SetStateAction<string | null>>;
  queue: string[];
  setQueue: React.Dispatch<React.SetStateAction<string[]>>;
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
  setTrackActivity,
  getSmartDjContext,
  activeTrackId,
  setActiveTrackId,
  queue,
  setQueue,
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
  const pendingMusicResumeRef = useRef<{ trackId: string; position: number } | null>(null);
  const pendingPodcastStartRef = useRef<{ episodeId: string; position: number } | null>(null);
  const pendingPodcastResumeRef = useRef<PodcastPendingResume | null>(null);
  const activeAudioSourceKeyRef = useRef<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [positionSource] = useState(createPlaybackPosition);
  const setProgress = positionSource.set;
  const observePosition = activePodcastEpisode || subscribeToMusicProgress;
  const progress = usePlaybackPosition(observePosition ? positionSource : positionSource.read(), "transport");
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.8);
  const [shuffle, setShuffle] = useState(false);
  const [shuffleOrder, setShuffleOrder] = useState<string[]>([]);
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
  const restoredOrderRef = useRef<string[] | null>(null);
  const releaseRef = useRef<NativeRelease | null>(null);
  const live = useRef({ handleTimeUpdate, onEnded, acceptNativeTrack });
  live.current = { handleTimeUpdate, onEnded, acceptNativeTrack };

  function currentMedia() { return nativeRef.current ?? audioRef.current; }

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
  }, [activePodcastEpisode?.episodeId, activeTrackId]);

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
      ? `music\0${playbackSourceKey(activePlayback.track)}`
      : null;

  const baseQueueIds = useMemo(
    () => projectPlayableQueue(queue, tracks.map((track) => track.id)),
    [queue, tracks],
  );

  const playbackQueueIds = useMemo(
    () => shuffle && haveSameQueueItems(shuffleOrder, baseQueueIds) ? shuffleOrder : baseQueueIds,
    [baseQueueIds, shuffle, shuffleOrder],
  );

  // Consecutive commands can be batched into one React commit. Advance
  // both intent projections synchronously between those commands; rebase
  // from committed state whenever the queue/order is changed elsewhere.
  const queueInsertionRef = useRef({ queue, order: playbackQueueIds });
  useLayoutEffect(() => {
    queueInsertionRef.current = { queue, order: playbackQueueIds };
  }, [queue, playbackQueueIds]);

  function nativeProgram() {
    return {
      queue: baseQueueIds, shuffled: shuffle ? playbackQueueIds : null, repeat, adaptivePrevious,
      history: playHistory, radio: smartDjSessionRef.current?.id ?? null,
    };
  }

  useEffect(() => {
    if (persistenceReady) nativeRef.current?.configure(nativeProgram());
  }, [baseQueueIds, shuffle, playbackQueueIds, repeat, adaptivePrevious, persistenceReady]);

  function acceptNativeTrack(state: Status) {
    beginPlayAttempt();
    const fallback = state.event === "fallback";
    const same = activeTrackId === state.id;
    musicPlaybackIntentRef.current = fallback ? (!same || musicPlaybackIntentRef.current) : state.playing;
    musicPositionRef.current = { trackId: state.id, position: state.position };
    pendingMusicResumeRef.current = fallback ? musicPositionRef.current : null;
    if (state.change) {
      setPlayHistory(state.change.history);
      if (state.change.shuffled) setShuffleOrder(state.change.shuffled);
      const refill = state.change.refill;
      if (refill && smartDjSessionRef.current?.id === refill.session) {
        maintainSmartDjAfterMove(refill.skip ? "user" : "ended", refill.departed, state.id);
      }
      const ongoing = state.change.continuing;
      if (fallback && same && ongoing) {
        // The element continues the same listen. Its eventual end is deduplicated by ID.
        playbackSessionRef.current = { ...ongoing, trackId: state.id, startedAt: Date.now(),
          clockPosition: state.position, consuming: false, countedPlay: false, countedComplete: false, finalized: false };
        persistedMusicSessionIdsRef.current.add(ongoing.sessionId);
      }
    }
    setActiveTrackId(state.id);
    setProgress(state.position);
    setDuration(state.duration);
    setIsPlaying(state.playing);
    if (state.event === "transport" && same && state.playing && activeTrack &&
        analysisSourceRef.current !== activePlaybackSourceKey) {
      analysisSourceRef.current = activePlaybackSourceKey;
      void audioEngineRef.current?.preAnalyzeBeatGrid(activeTrack);
    }
  }

  const activePlaybackIndex = useMemo(() => playbackQueueIds.indexOf(activeTrackId ?? ""),
    [playbackQueueIds, activeTrackId]);
  // An unavailable selection remains selected until the user deliberately
  // moves to another playable item. With no playable cursor, navigation uses
  // the projected queue edge (the same rule as resolveQueueMove).
  const canMovePrevious = !activePodcastEpisode && (unavailableMusicTrackId
    ? playbackQueueIds.length > 0
    : Boolean(activeTrack) && (repeat === "all" ? playbackQueueIds.length > 1 : activePlaybackIndex > 0));
  const canMoveNext = !activePodcastEpisode && (unavailableMusicTrackId
    ? playbackQueueIds.length > 0
    : Boolean(activeTrack) && (repeat === "all"
      ? playbackQueueIds.length > 1
      : activePlaybackIndex >= 0 && activePlaybackIndex < playbackQueueIds.length - 1));

  useEffect(() => {
    if (!restored) return;
    const libraryIds = tracks.map((track) => track.id);

    setQueue(current => current.length ? current : libraryIds.length ? libraryIds : current);
    setActiveTrackId((current) => reconcileActiveTrack(current, queue, libraryIds));
  }, [restored, tracks]);

  useEffect(() => {
    const order = restoredOrderRef.current;
    restoredOrderRef.current = null;
    if (shuffle && order && haveSameQueueItems(order, baseQueueIds)) return;
    if (!shuffle) {
      setShuffleOrder([]);
      return;
    }

    setShuffleOrder(current => haveSameQueueItems(current, baseQueueIds) ? current : createShuffleOrder(baseQueueIds, activeTrackId));
  }, [baseQueueIds, shuffle]);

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
    const startedPlayback = release ? release.done.then(() => {
      if (!isCurrentPlayAttempt({ sourceKey, attempt: playAttempt }, audioPlayAttemptRef.current, activeAudioSourceKeyRef.current)) return;
      return audio.play();
    }) : audio.play();
    void startedPlayback
      .then(() => {
        if (
          !isCurrentPlayAttempt(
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
          !isCurrentPlayAttempt(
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
    const existing = nativeRef.current;
    const connection = activePlayback?.kind === "music" && connectionRef.current?.state.id === activePlayback.track.id
      ? connectionRef.current : undefined;
    const adopting = existing && activePlayback?.kind === "music" && existing.id === activePlayback.track.id;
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
          nativeRef.current = new NativePlayback(attached.state.id, volume, null, {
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
      : convertFileSrc(activePlayback.track.path, "zone-audio");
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
    const bindElement = () => {
      audio.crossOrigin = "anonymous";
      audio.src = sourceUrl;
      audio.load();
      audio.playbackRate = activePlayback.kind === "podcast" ? podcastPlaybackRate : 1;
    };
    if (activePlayback.kind === "music" && nativeMusicAvailable() && !compatible) {
      const callbacks: ConstructorParameters<typeof NativePlayback>[3] = {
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
      const source = adopting ? existing : new NativePlayback(activePlayback.track.id, volume,
        releaseRef.current, callbacks, persistenceReadyRef.current ? nativeProgram() : undefined, connection);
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
      if (activePlayback.kind === "music") sampleMusicClock();
      // A controller transition already owns the next source before React
      // cleans up the previous track's UI. Never close that new source here.
      if (activePlayback.kind !== "music" || nativeRef.current?.id === activePlayback.track.id) retireNative();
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
    // Selecting an ordinary source explicitly ends the previous radio. The
    // cursor-only playQueueTrack route deliberately does not do this.
    clearSmartDjSession();
    setQueue(sourceTracks.map((item) => item.id));
    selectMusicTrack(track);
  }

  function playQueueTrack(track: Track) {
    // Selecting an existing queue item moves the cursor. It must never turn
    // the displayed shuffle order (or filtered available view) into a new
    // durable source.
    if (!playbackQueueIds.includes(track.id)) return;
    selectMusicTrack(track);
  }

  function selectMusicTrack(track: Track) {
    musicPlaybackIntentRef.current = true;
    pendingMusicResumeRef.current = null;
    cancelPodcastSessionRestore();
    if (activePodcastEpisode) {
      stopPodcastForMusic();
      setActiveTrackId(track.id);
      return;
    }
    if (track.id === activeTrackId) {
      recordMusicDeparture("replaced");
      restartCurrentPlayback();
    }
    else {
      recordMusicDeparture("replaced");
      beginPlayAttempt();
      setActiveTrackId(track.id);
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
      setQueue(materialized.tracks.map((track) => track.id));
      if (shuffle) {
        setShuffleOrder(materialized.tracks.map((track) => track.id));
      }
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
    setQueue(materialized.tracks.map((track) => track.id));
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
    setQueue((current) => {
      const base = current.length > 0 ? current : playbackQueueIds;
      const activeIndex = cursor ? base.indexOf(cursor) : -1;
      const head = activeIndex >= 0 ? base.slice(0, activeIndex + 1) : base;
      const merged = [...head];
      for (const id of upcoming) {
        if (!merged.includes(id) && trackMap.has(id)) merged.push(id);
      }
      return merged;
    });
    smartDjSessionRef.current = nextSession;
    persistSmartDjSession(nextSession);
    if (nextSession.status === "exhausted") {
      showActionNotice("SmartDJ 可推荐歌曲已接近播完");
    }
  }

  function playTracks(targetTracks: Track[], options?: { preserveSmartDj?: boolean }) {
    if (targetTracks.length === 0) return;
    musicPlaybackIntentRef.current = true;
    pendingMusicResumeRef.current = null;
    if (!options?.preserveSmartDj) clearSmartDjSession();
    cancelPodcastSessionRestore();
    setQueue(targetTracks.map((track) => track.id));
    if (activePodcastEpisode) {
      stopPodcastForMusic();
      setActiveTrackId(targetTracks[0].id);
      return;
    }
    if (targetTracks[0].id === activeTrackId) {
      recordMusicDeparture("replaced");
      restartCurrentPlayback();
    }
    else {
      recordMusicDeparture("replaced");
      beginPlayAttempt();
      setActiveTrackId(targetTracks[0].id);
    }
  }

  function appendToQueue(targetTracks: Track[], mode: QueueInsertMode = queueInsertMode) {
    if (!targetTracks.length) return;
    const plan = planQueueInsertion({
      queue: queueInsertionRef.current.queue, playbackOrder: queueInsertionRef.current.order,
      libraryIds: tracks.map(track => track.id),
      activeTrackId, shuffle, trackIds: targetTracks.map(track => track.id), mode,
    });
    if (!plan.changed) {
      showActionNotice("队列未改变");
      return;
    }
    queueInsertionRef.current = { queue: plan.queue, order: plan.shuffleOrder };
    setQueue(plan.queue);
    // Both state writes derive from the same intent. The resulting playable
    // order has exactly the new base membership, so the shuffle effect does
    // not regenerate it and erase the explicit insertion.
    if (shuffle) setShuffleOrder(plan.shuffleOrder);
    showActionNotice(mode === "play_next"
      ? "已调整下一首播放顺序"
      : `已添加 ${plan.added} 首歌曲到正在播放`);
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

  function move(delta: 1 | -1, reason: "user" | "ended" = "user"): QueueMoveResult | undefined {
    cancelPodcastSessionRestore();
    if (activePodcastEpisode) return { kind: "boundary" };
    if (baseQueueIds.length === 0) return { kind: "empty" };
    if (nativeRef.current?.managed && reason === "user") {
      musicPlaybackIntentRef.current = true;
      nativeRef.current.advance(delta === 1 ? "next" : "previous");
      return;
    }
    if (delta === -1 && reason === "user") {
      const currentTime = currentMedia()?.currentTime ?? positionSource.read();
      if (resolvePreviousAction(currentTime, adaptivePrevious) === "restart" && activeTrack) {
        restartCurrentPlayback();
        return { kind: "restart", trackId: activeTrack.id };
      }
    }

    let playbackOrder = playbackQueueIds;
    if (shuffle && !haveSameQueueItems(shuffleOrder, baseQueueIds)) {
      playbackOrder = createShuffleOrder(baseQueueIds, activeTrackId);
      setShuffleOrder(playbackOrder);
    }
    const activeIndex = playbackOrder.indexOf(activeTrackId ?? "");
    if (shuffle && repeat === "all" && delta === 1 && activeIndex === playbackOrder.length - 1 && playbackOrder.length > 1) {
      playbackOrder = createShuffleOrder(baseQueueIds, activeTrackId);
      setShuffleOrder(playbackOrder);
    }

    const skippedTrackId = delta === 1 ? activeTrackId : null;
    const result = resolveQueueMove(playbackOrder, activeTrackId, delta, repeat);
    if (reason === "user" && (result.kind === "move" || result.kind === "restart")) {
      recordMusicDeparture(delta === 1 ? "skipped" : "replaced");
    }
    if (result.kind === "restart") restartCurrentPlayback();
    if (result.kind === "move") {
      musicPlaybackIntentRef.current = true;
      pendingMusicResumeRef.current = null;
      setActiveTrackId(result.trackId);
    }
    const radioId = smartDjSessionRef.current?.id;
    const radioGeneration = radioRequest.current;
    if (radioId && (result.kind === "move" || result.kind === "boundary" || result.kind === "empty")) {
      const cursor = result.kind === "move" ? result.trackId : activeTrackId;
      // A deferred refill belongs to the session that requested it, not a new
      // radio created (or an ordinary source selected) since that user action.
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
    const position = nextDuration > 0 && resume.position < nextDuration - 1 ? Math.max(0, resume.position) : 0;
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
      else musicPlaybackIntentRef.current = true;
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

  function restoreNative(connection: NativeConnection, durableQueue?: string[]) {
    const { state, queue, repeat, adaptivePrevious } = connection;
    const order = state.change?.shuffled;
    connectionRef.current = connection;
    restoredOrderRef.current = order ?? null;
    musicPlaybackIntentRef.current = state.playing || state.event === "fallback";
    pendingMusicResumeRef.current = null;
    musicPositionRef.current = { trackId: state.id, position: state.position };
    setActiveTrackId(state.id);
    // The host owns the transport projection, not unavailable queue entries.
    setQueue(durableQueue ?? queue);
    setPlayHistory(state.change?.history ?? []);
    setShuffle(Boolean(order));
    setShuffleOrder(order ?? []);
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
