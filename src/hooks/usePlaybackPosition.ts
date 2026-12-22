import { useCallback, useSyncExternalStore } from "react";
import { isDocumentVisible, WINDOW_VISIBILITY_EVENT } from "../utils/visualizerBus";

export type PlaybackPosition = {
  read: () => number;
  subscribe: (notify: () => void) => () => void;
};

// Only the media element advances the playback clock. Commits are
// confined to subscribers. Explicit seeks and restores use the same publisher.
export function createPlaybackPosition() {
  let seconds = 0;
  const listeners = new Set<() => void>();
  return {
    read: () => seconds,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    set(next: number) {
      if (Object.is(seconds, next)) return;
      seconds = next;
      for (const notify of listeners) notify();
    },
  };
}

export function usePlaybackPosition(
  position: number | PlaybackPosition,
  consumer: "display" | "transport" = "display",
) {
  const source = typeof position === "number" ? null : position;
  const subscribe = useCallback((notify: () => void) => {
    if (!source) return () => {};
    if (consumer === "transport" || typeof document === "undefined") return source.subscribe(notify);

    // Only presentation sleeps. On show, read the latest audio position once.
    const refresh = () => { if (isDocumentVisible()) notify(); };
    const unsubscribe = source.subscribe(refresh);
    document.addEventListener("visibilitychange", refresh);
    document.addEventListener(WINDOW_VISIBILITY_EVENT, refresh);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", refresh);
      document.removeEventListener(WINDOW_VISIBILITY_EVENT, refresh);
    };
  }, [source, consumer]);
  const read = typeof position === "number" ? () => position : position.read;
  return useSyncExternalStore(subscribe, read, read);
}
