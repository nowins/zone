import { useEffect, useRef } from "react";
import type { PlaybackPosition } from "./usePlaybackPosition";
import { invoke } from "../app/viewRequests.js";
import { listen } from "../app/nativeEvents";
type SystemMediaCommand = {
  action: "play" | "pause" | "toggle" | "previous" | "next" | "seek" | "favorite";
  positionSeconds?: number | null;
};

type SystemMediaCallbacks = {
  onPlay: () => void;
  onPause: () => void;
  onToggle: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onSeek: (positionSeconds: number) => void;
  onFavorite: () => void;
};

type SystemMediaOptions = SystemMediaCallbacks & {
  ready?: boolean;
  media: {
    id: string;
    title: string;
    artist: string;
    album: string;
    coverPath?: string | null;
  } | null;
  isPlaying: boolean;
  canPrevious: boolean;
  canNext: boolean;
  duration: number;
  position: number | PlaybackPosition;
  isFavorite: boolean;
};

export function useSystemMedia({
  ready = true,
  media,
  isPlaying,
  canPrevious,
  canNext,
  duration,
  position,
  isFavorite,
  onPlay,
  onPause,
  onToggle,
  onPrevious,
  onNext,
  onSeek,
  onFavorite,
}: SystemMediaOptions) {
  const callbacksRef = useRef<SystemMediaCallbacks>({
    onPlay,
    onPause,
    onToggle,
    onPrevious,
    onNext,
    onSeek,
    onFavorite,
  });
  const lastTimelineUpdateRef = useRef(0);
  const lastTimelineTrackRef = useRef<string | null>(null);
  const lastCommandRef = useRef<{ action: SystemMediaCommand["action"]; at: number } | null>(null);

  callbacksRef.current = {
    onPlay,
    onPause,
    onToggle,
    onPrevious,
    onNext,
    onSeek,
    onFavorite,
  };

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void listen<SystemMediaCommand>("system-media-command", ({ payload }) => {
      const callbacks = callbacksRef.current;
      // Debounce only repeated relative commands; explicit pause must never be lost.
      const now = performance.now();
      const previous = lastCommandRef.current;
      if (["toggle", "previous", "next", "favorite"].includes(payload.action)
        && previous?.action === payload.action && now - previous.at < 120) return;
      lastCommandRef.current = { action: payload.action, at: now };
      switch (payload.action) {
        case "play":
          callbacks.onPlay();
          break;
        case "pause":
          callbacks.onPause();
          break;
        case "toggle":
          callbacks.onToggle();
          break;
        case "previous":
          callbacks.onPrevious();
          break;
        case "next":
          callbacks.onNext();
          break;
        case "seek":
          if (typeof payload.positionSeconds === "number") callbacks.onSeek(payload.positionSeconds);
          break;
        case "favorite":
          callbacks.onFavorite();
          break;
      }
    })
      .then((stopListening) => {
        if (disposed) stopListening();
        else unlisten = stopListening;
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!ready) return;
    void invoke("update_system_media", {
      state: {
        track: media
          ? {
              id: media.id,
              coverPath: media.coverPath ?? null,
              title: media.title,
              artist: media.artist,
              album: media.album,
            }
          : null,
        isPlaying,
        canPrevious,
        canNext,
        isFavorite,
      },
    }).catch(() => undefined);
  }, [ready, media, isPlaying, canPrevious, canNext, isFavorite]);

  useEffect(() => {
    if (!ready) return;
    const update = () => {
      const now = performance.now();
      const trackChanged = lastTimelineTrackRef.current !== (media?.id ?? null);
      if (!trackChanged && now - lastTimelineUpdateRef.current < 1_000) return;
      lastTimelineTrackRef.current = media?.id ?? null;
      lastTimelineUpdateRef.current = now;
      if (!media || !Number.isFinite(duration) || duration <= 0) return;
      const seconds = typeof position === "number" ? position : position.read();
      void invoke("update_system_media_timeline", {
        durationSeconds: duration,
        positionSeconds: Math.min(duration, Math.max(0, Number.isFinite(seconds) ? seconds : 0)),
      }).catch(() => undefined);
    };
    update();
    if (typeof position !== "number") return position.subscribe(update);
  }, [ready, media, duration, position]);
}
