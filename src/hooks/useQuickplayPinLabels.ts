import { useEffect, useMemo, useRef, useState } from "react";
import type { HomePin, PinTrackLabel, Track } from "../types";

const EMPTY_LABELS: ReadonlyMap<string, PinTrackLabel> = new Map();
type ReadLabels = (ids: string[]) => Promise<PinTrackLabel[]>;

/** Current view projection only. No persistence, full library reads or scans. */
export function useQuickplayPinLabels(enabled: boolean, pins: readonly HomePin[], tracks: ReadonlyMap<string, Track>,
  committedIdsKey: string, read: ReadLabels) {
  const requestKey = useMemo(() => {
    if (!enabled) return "[]";
    const committed = new Set<string>(JSON.parse(committedIdsKey));
    return JSON.stringify(pins.filter(pin => pin.kind === "track" && committed.has(pin.targetId) && !tracks.has(pin.targetId))
      .map(pin => pin.targetId).sort());
  }, [enabled, pins, tracks, committedIdsKey]);
  const [result, setResult] = useState<{ key: string; labels: ReadonlyMap<string, PinTrackLabel> } | null>(null);
  const pending = useRef<{ key: string; promise: Promise<PinTrackLabel[]> } | null>(null);

  useEffect(() => {
    if (requestKey === "[]") { pending.current = null; setResult(null); return; }
    setResult(current => current?.key === requestKey ? current : null);
    const ids: string[] = JSON.parse(requestKey);
    const requested = new Set(ids);
    let live = true;
    let promise = pending.current?.key === requestKey ? pending.current.promise : undefined;
    if (!promise) {
      promise = Promise.resolve().then(() => read(ids));
      pending.current = { key: requestKey, promise };
      const settled = () => { if (pending.current?.promise === promise) pending.current = null; };
      void promise.then(settled, settled);
    }
    void promise.then(rows => {
      if (!live) return;
      const labels = Array.isArray(rows) ? new Map(rows.filter(row => requested.has(row.id)).map(row => [row.id, row])) : EMPTY_LABELS;
      setResult({ key: requestKey, labels });
    }, () => {
      if (live) setResult({ key: requestKey, labels: EMPTY_LABELS });
    });
    return () => { live = false; };
  }, [requestKey, read]);

  return {
    labels: result?.key === requestKey ? result.labels : EMPTY_LABELS,
    loading: requestKey !== "[]" && result?.key !== requestKey,
  };
}
