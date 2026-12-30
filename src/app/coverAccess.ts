import { createContext } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { invoke } from "./viewRequests.js";
import type { Track } from "../types";

type Grant = [path: string, version: number[] | null];
const BATCH_SIZE = 128;

// A resolver belongs to a single committed library snapshot. Metadata overlays
// and podcast images have their own native grants and do not use this index.
export function createCoverAccess(tracks: Track[]) {
  const ids = new Map<string, string>();
  for (const track of tracks) {
    const path = track.local_metadata ? track.local_metadata.cover_path : track.cover_path;
    if (path && !ids.has(path)) ids.set(path, track.id);
  }
  const ready = new Map<string, string>();
  const pending = new Map<string, Promise<string | null>>();
  const requests = new Map<string, (url: string | null) => void>();
  let running = false;

  async function drain() {
    running = true;
    while (requests.size) {
      const batch = new Map<string, (url: string | null) => void>();
      for (const [path, callback] of requests) {
        batch.set(path, callback);
        requests.delete(path);
        if (batch.size === BATCH_SIZE) break;
      }
      try {
        const trackIds = Array.from(batch.keys(), path => ids.get(path)!);
        const grants = await invoke<Grant[]>("music_allow_covers", { trackIds });
        for (const [path, revision] of grants) {
          if (!batch.has(path)) continue;
          const url = convertFileSrc(path);
          ready.set(path, revision ? `${url}?v=${revision.join(".")}` : url);
        }
      } catch {
        // The cover falls back to initials. Re-entering the view can retry.
      }
      for (const [path, resolve] of batch) {
        pending.delete(path);
        resolve(ready.get(path) ?? null);
      }
    }
    running = false;
  }

  function peek(path: string) {
    return ids.has(path) ? ready.get(path) ?? null : convertFileSrc(path);
  }

  function resolve(path: string) {
    const url = peek(path);
    if (url) return Promise.resolve(url);
    const previous = pending.get(path);
    if (previous) return previous;
    const result = new Promise<string | null>(accept => requests.set(path, accept));
    pending.set(path, result);
    if (!running && requests.size === 1) queueMicrotask(drain);
    return result;
  }

  return { peek, resolve };
}

export type CoverAccess = ReturnType<typeof createCoverAccess>;
export const CoverAccessContext = createContext(createCoverAccess([]));
