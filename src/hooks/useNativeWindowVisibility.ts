import { useEffect } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "../app/nativeEvents";
import { WINDOW_VISIBILITY_EVENT } from "../utils/visualizerBus";

const WINDOW_CHANGED = "zone-window-changed";
export const TRAY_REQUESTED = "zone-close-to-tray";
const IDLE_MEMORY_DELAY_MS = 15_000;

export function refreshWindowVisibility() {
  window.dispatchEvent(new window.Event(WINDOW_CHANGED));
}

export function closedToTray() {
  refreshWindowVisibility();
  window.dispatchEvent(new window.Event(TRAY_REQUESTED));
}

/** WebView2 may remain document-visible when its native window is hidden. */
export function useNativeWindowVisibility() {
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    let pending = false;
    let dirty = false;
    let fallback = false;
    let timer: number | undefined;
    let idleTimer: number | undefined;
    let idle = false;
    const stops: Array<() => void> = [];

    const schedule = (delay: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(sync, delay);
    };
    const sync = async () => {
      if (!alive) return;
      if (pending) { dirty = true; return; }
      window.clearTimeout(timer);
      pending = true;
      try {
        const visible = await invoke<boolean>("get_main_window_visibility", { idle });
        if (!alive) return;
        const value = String(visible);
        if (document.documentElement.dataset.zoneWindowVisible !== value) {
          // A quick task switch should keep hot pages. One delayed visibility
          // check lets the host lower its budget only if still hidden.
          window.clearTimeout(idleTimer);
          idle = false;
          if (!visible) {
            idleTimer = window.setTimeout(() => {
              idle = true;
              void sync();
            }, IDLE_MEMORY_DELAY_MS);
          }
          document.documentElement.dataset.zoneWindowVisible = value;
          document.dispatchEvent(new window.Event(WINDOW_VISIBILITY_EVENT));
        }
        if (fallback) schedule(5000);
      } catch {
        if (alive) schedule(1000);
      } finally {
        pending = false;
        if (dirty) { dirty = false; void sync(); }
      }
    };

    // Coalesce native resize bursts, including minimize/restore without focus.
    const observe = async (event: string) => {
      try {
        const unlisten = await listen(event, () => { if (alive) schedule(80); });
        if (alive) stops.push(unlisten);
        else unlisten();
      } catch {
        fallback = true;
      }
    };
    void Promise.all([observe("tauri://resize"), observe("zone://window-show-changed")]).then(sync);
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    window.addEventListener(WINDOW_CHANGED, sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      alive = false;
      stops.forEach(stop => stop());
      window.clearTimeout(idleTimer);
      window.clearTimeout(timer);
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      window.removeEventListener(WINDOW_CHANGED, sync);
      document.removeEventListener("visibilitychange", sync);
      delete document.documentElement.dataset.zoneWindowVisible;
    };
  }, []);
}
