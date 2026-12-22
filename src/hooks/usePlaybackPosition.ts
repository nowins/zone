import { useSyncExternalStore } from "react";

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

const noSubscription = () => () => {};

export function usePlaybackPosition(position: number | PlaybackPosition) {
  const read = typeof position === "number" ? () => position : position.read;
  return useSyncExternalStore(typeof position === "number" ? noSubscription : position.subscribe, read, read);
}
