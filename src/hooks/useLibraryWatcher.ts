import { useEffect, useRef } from "react";
import { invoke } from "../app/viewRequests.js";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { bindNative } from "../app/nativeEvents";
import type { MusicFolder } from "../types";

const LIBRARY_REFRESH_DEBOUNCE_MS = 800;

type LibraryFilesChanged = {
  paths: string[];
  fullScan: boolean;
};

// Bound hints even during a large folder move. Undefined means a full reread.
export function mergeScanPaths(a?: string[], b?: string[]) {
  if (!a || !b) return undefined;
  const paths = new Set([...a, ...b]);
  return paths.size > 256 ? undefined : Array.from(paths);
}

export function useLibraryWatcher(
  folders: MusicFolder[],
  enabled: boolean,
  onLibraryChanged: (paths?: string[]) => void,
) {
  const onLibraryChangedRef = useRef(onLibraryChanged);
  const folderKey = enabled ? folders.map((folder) => folder.path).join("\u0000") : "";
  onLibraryChangedRef.current = onLibraryChanged;

  useEffect(() => {
    // The host continues watching the real folders during a view rebuild.
    if (!enabled && "__ZONE_RESUME__" in window) return;
    let cancelled = false;
    let unlisten: UnlistenFn | undefined;
    let refreshTimer: number | null = null;
    let pending: string[] | undefined = [];
    const watchedFolders = folderKey ? folderKey.split("\u0000") : [];

    void bindNative(async () => {
      const stop = await listen<LibraryFilesChanged>("library-files-changed", ({ payload }) => {
        if (cancelled) return;
        pending = mergeScanPaths(pending, payload.fullScan ? undefined : payload.paths);
        if (refreshTimer !== null) window.clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(() => {
          refreshTimer = null;
          const paths = pending;
          pending = [];
          onLibraryChangedRef.current(paths);
        }, LIBRARY_REFRESH_DEBOUNCE_MS);
      });
      // Also replay missed changes if an activation cancelled the release.
      if (!cancelled) await invoke("watch_music_folders", { folders: watchedFolders }).catch((error) => {
        if (import.meta.env.DEV) console.warn("[library] folder watcher unavailable", error);
      });
      return stop;
    }).then(stop => {
      if (cancelled) stop();
      else unlisten = stop;
    }).catch(error => {
      if (import.meta.env.DEV) console.warn("[library] unable to subscribe to folder changes", error);
    });

    return () => {
      cancelled = true;
      unlisten?.();
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
    };
  }, [enabled, folderKey]);
}
