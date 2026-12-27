import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AudioLines } from "lucide-react";
import { useCollectionRows } from "../hooks/useCollectionRows";
import type { Track } from "../types";

const ROW_GAP = 2;
// The initial 560px viewport fits ten rows, plus three overscan rows on either side.
const FULL_QUEUE_LIMIT = 16;

type QueueProps = {
  ids: string[];
  tracks: Map<string, Track>;
  track: Track | null;
  open: boolean;
  onPlay: (item: Track) => void;
};

export const NowPlayingQueue = memo(function NowPlayingQueue({ ids, tracks, track, open, onPlay }: QueueProps) {
  const list = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const active = useMemo(() => track ? ids.indexOf(track.id) : -1, [ids, track?.id]);
  const rows = useCollectionRows(list, ids.length, true, 54 + ROW_GAP, 0, ".now-panel-upcoming button", ROW_GAP, FULL_QUEUE_LIMIT);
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
  }, [active, track?.id, open, virtual, stride]);

  // Preserve native Tab order even after the user scrolls a focused row out
  // of the viewport. Keep both list boundaries reachable from adjacent controls.
  const indices = useMemo(() => {
    const visible = new Set<number>();
    for (let i = start; i < end; i++) visible.add(i);
    if (virtual) {
      visible.add(0);
      visible.add(ids.length - 1);
      if (active >= 0) visible.add(active);
      if (focus !== null) {
        for (let i = focus - 1; i <= focus + 1; i++) if (i >= 0 && i < ids.length) visible.add(i);
      }
    }
    return [...visible].sort((a, b) => a - b);
  }, [start, end, virtual, ids.length, active, focus]);

  return (
    <div className="now-panel-tracks" ref={list}
      onBlur={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocus(null); }}>
      {ids.length === 0 ? (
        <div className="now-panel-empty">
          <strong>暂无播放</strong>
          <span>请选择一首歌曲</span>
        </div>
      ) : null}
      <div className="now-panel-upcoming" role="list"
        style={virtual ? { position: "relative", height: ids.length * stride - ROW_GAP, display: "block" } : undefined}>
        {indices.map(index => {
          const item = tracks.get(ids[index]) ?? (track?.id === ids[index] ? track : null);
          if (!item) return null;
          return (
            <div key={`${item.id}-${index}`} role="listitem" aria-posinset={index + 1} aria-setsize={ids.length}
              style={virtual ? { position: "absolute", insetInline: 0, top: index * stride } : { minWidth: 0 }}>
              <button className={item.id === track?.id ? "now-panel-current" : undefined}
                aria-current={item.id === track?.id ? "true" : undefined}
                onFocus={virtual ? () => setFocus(index) : undefined} onClick={() => onPlay(item)}>
                <div className="queue-row">
                  <AudioLines size={16} aria-hidden="true" style={{ visibility: item.id === track?.id ? "visible" : "hidden" }} />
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
