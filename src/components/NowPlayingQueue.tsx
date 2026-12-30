import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AudioLines } from "lucide-react";
import { useCollectionRows } from "../hooks/useCollectionRows";
import type { QueueEntry, Track } from "../types";

const ROW_GAP = 2;
// The initial 560px viewport fits ten rows, plus three overscan rows on either side.
const FULL_QUEUE_LIMIT = 16;

type QueueProps = {
  entries: QueueEntry[];
  activeEntryId: string | null;
  tracks: Map<string, Track>;
  open: boolean;
  onPlay: (item: QueueEntry) => void;
};

export const NowPlayingQueue = memo(function NowPlayingQueue({ entries, activeEntryId, tracks, open, onPlay }: QueueProps) {
  const list = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const active = useMemo(() => entries.findIndex(item => item.entryId === activeEntryId), [entries, activeEntryId]);
  const rows = useCollectionRows(list, entries.length, true, 54 + ROW_GAP, 0, ".now-panel-upcoming button", ROW_GAP, FULL_QUEUE_LIMIT);
  const { virtual, start, end, stride } = rows;

  useLayoutEffect(() => {
    const area = list.current;
    if (!open || !area || active < 0) return;
    if (virtual) { rows.scrollToIndex(active); return; }
    const current = area.querySelector<HTMLElement>('[aria-current="true"]');
    if (!current) return;
    const viewport = area.getBoundingClientRect();
    const row = current.getBoundingClientRect();
    if (row.top < viewport.top) area.scrollTop += row.top - viewport.top;
    else if (row.bottom > viewport.bottom) area.scrollTop += row.bottom - viewport.bottom;
  }, [active, activeEntryId, open, virtual, stride]);

  // Preserve native Tab order even after the user scrolls a focused row out
  // of the viewport. Keep both list boundaries reachable from adjacent controls.
  const indices = useMemo(() => {
    const visible = new Set<number>();
    for (let i = start; i < end; i++) visible.add(i);
    if (virtual) {
      visible.add(0);
      visible.add(entries.length - 1);
      if (active >= 0) visible.add(active);
      if (focus !== null) {
        for (let i = focus - 1; i <= focus + 1; i++) if (i >= 0 && i < entries.length) visible.add(i);
      }
    }
    return [...visible].sort((a, b) => a - b);
  }, [start, end, virtual, entries.length, active, focus]);

  return (
    <div className="now-panel-tracks" ref={list}
      onBlur={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocus(null); }}>
      {entries.length === 0 ? (
        <div className="now-panel-empty">
          <strong>暂无播放</strong>
          <span>请选择一首歌曲</span>
        </div>
      ) : null}
      <div className="now-panel-upcoming" role="list" aria-label="正在播放列表"
        style={virtual ? { position: "relative", height: entries.length * stride - ROW_GAP, display: "block" } : undefined}>
        {indices.map(index => {
          const entry = entries[index];
          const item = tracks.get(entry.trackId);
          const current = entry.entryId === activeEntryId;
          if (!item) return null;
          return (
            <div key={entry.entryId} data-queue-entry-id={entry.entryId} role="listitem" aria-posinset={index + 1} aria-setsize={entries.length}
              style={virtual ? { position: "absolute", insetInline: 0, top: index * stride } : { minWidth: 0 }}>
              <button className={current ? "now-panel-current" : undefined}
                aria-current={current ? "true" : undefined}
                onFocus={virtual ? () => setFocus(index) : undefined} onClick={() => onPlay(entry)}>
                <div className="queue-row">
                  <AudioLines size={16} aria-hidden="true" style={{ visibility: current ? "visible" : "hidden" }} />
                  <strong>{item.title}</strong>
                </div>
                <span>{item.artist}</span>
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
});
