import { useEffect, type RefObject } from "react";
import { WINDOW_VISIBILITY_EVENT } from "../utils/visualizerBus";
import { useEvent } from "./useEvent";
import { refreshWindowVisibility, TRAY_REQUESTED } from "./useNativeWindowVisibility";
import { suspendNativeEvents } from "../app/nativeEvents";
import { hasViewRequests, suspendViewRequests } from "../app/viewRequests";
import type { NativePlayback } from "./nativePlayback";

const TRAY_DELAY_MS = 30_000;
const RECENT_RELEASE_MS = 180_000;
const REPEAT_DELAY_MS = 60_000;
const DRAIN_LIMIT_MS = 30_000;
const INTERACTIVE = [
  '[aria-modal="true"]', '[role="dialog"]', '[role="alertdialog"]', '[aria-busy="true"]',
  ".quick-pins-grid.editing", ".dragging", ".is-dragging", ".is-drop-target", ".now-fullscreen",
  '[contenteditable="true"]', "textarea", "input:focus:not([type=range])",
].join(",");

type Candidate = {
  source: NativePlayback;
  snapshot: () => string | null;
  flush: () => Promise<void>;
};

/** Only a successful, explicit close-to-tray arms the one-shot timer.
 * Focus, minimize, document visibility and screen locks cannot start it. */
export function useTrayRelease(candidate: () => Candidate | null, previousRelease: RefObject<number>) {
  const latest = useEvent(candidate);
  useEffect(() => {
    let timer: number | undefined;
    let generation = 0;
    let dragging = false;
    const beginDrag = () => { dragging = true; };
    const endDrag = () => { dragging = false; };
    const cancel = () => {
      generation++;
      window.clearTimeout(timer);
    };
    const hidden = () => document.documentElement.dataset.zoneWindowVisible === "false";
    const visibility = () => { if (!hidden()) cancel(); };
    const attempt = async (ticket: number, deadline = performance.now() + DRAIN_LIMIT_MS) => {
      const allowed = () => ticket === generation && hidden() && !dragging && !document.querySelector(INTERACTIVE);
      if (!allowed()) return;
      const before = latest();
      if (!before) return;
      const retry = () => {
        if (performance.now() < deadline && allowed()) {
          timer = window.setTimeout(() => { void attempt(ticket, deadline).catch(() => {}); }, 500);
        }
      };
      if (hasViewRequests()) return retry();
      const key = before.source.key;
      await before.flush();
      const after = latest();
      if (!after || after.source !== before.source || key !== after.source.key || !allowed()) return;
      const scene = after.snapshot();
      if (!scene) return;
      const resumeRequests = suspendViewRequests();
      if (!resumeRequests) return retry();
      let resumeEvents: (() => Promise<void>) | undefined;
      let released = false;
      try {
        resumeEvents = await suspendNativeEvents();
        if (allowed() && latest()?.source.key === key) released = await after.source.releaseView(scene);
      } finally {
        if (!released) {
          resumeRequests();
          await resumeEvents?.();
          refreshWindowVisibility();
        }
      }
    };
    const arm = () => {
      cancel();
      const ticket = generation;
      // Rebuilding WebView2 is expensive. Only a real release can extend the
      // next wait. Warm reopens never move the three-minute window forward.
      const age = previousRelease.current === null ? Infinity : Date.now() - previousRelease.current;
      const delay = age >= 0 && age < RECENT_RELEASE_MS ? REPEAT_DELAY_MS : TRAY_DELAY_MS;
      timer = window.setTimeout(() => {
        // A failed flush, a concurrent activation or an unsupported host
        // leaves the original hidden window and player running.
        void attempt(ticket).catch(() => {});
      }, delay);
    };
    window.addEventListener(TRAY_REQUESTED, arm);
    document.addEventListener(WINDOW_VISIBILITY_EVENT, visibility);
    document.addEventListener("dragstart", beginDrag);
    document.addEventListener("dragend", endDrag);
    return () => {
      cancel();
      window.removeEventListener(TRAY_REQUESTED, arm);
      document.removeEventListener(WINDOW_VISIBILITY_EVENT, visibility);
      document.removeEventListener("dragstart", beginDrag);
      document.removeEventListener("dragend", endDrag);
    };
  }, [latest, previousRelease]);
}
