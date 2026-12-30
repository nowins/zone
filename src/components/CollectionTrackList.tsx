import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { ChevronDown, ChevronUp, Heart, Info, Play } from "lucide-react";
import { Button } from "./Button";
import { collectionGenreNames, nextCollectionTrackSort, type CollectionTrackSort, type CollectionTrackSortField } from "../utils/collectionBrowser";
import { formatTime } from "../utils/music";
import { albumReference, artistReference } from "../utils/collectionEntities";
import { CollectionLink, useCollectionContext } from "./CollectionContext";
import { usePinDrag } from "./tiles/usePinDrag";
import { useCollectionRows } from "../hooks/useCollectionRows";
import type { Track } from "../types";

/** Shared selection and playback behavior for every collection browser. */
export function CollectionTrackList({
  tracks, activeTrackId, onPlay, onContextMenu, favoriteTrackIds, onToggleFavorite,
  compact = false, label = "歌曲", emptyText = "暂无歌曲", listKey = label, playbackTracks,
  onReorder, scrollable = true, sort, onSortChange, showGenre = false, windowed = false,
  orderKey, numberMode = "position", trackPositions, rowIds, activeRowId,
}: {
  tracks: Track[];
  activeTrackId: string | null;
  onPlay: (track: Track, sourceTracks?: Track[]) => void;
  onContextMenu: (event: MouseEvent, track: Track) => void;
  favoriteTrackIds?: ReadonlySet<string>;
  onToggleFavorite?: (track: Track) => void;
  compact?: boolean;
  label?: string;
  emptyText?: string;
  listKey?: string;
  playbackTracks?: Track[];
  onReorder?: (trackId: string, targetId: string) => void;
  scrollable?: boolean;
  sort?: CollectionTrackSort;
  onSortChange?: (sort: CollectionTrackSort) => void;
  showGenre?: boolean;
  windowed?: boolean;
  orderKey?: string;
  numberMode?: "position" | "album";
  trackPositions?: ReadonlyMap<string, number>;
  rowIds?: string[];
  activeRowId?: string | null;
}) {
  const context = useCollectionContext();
  const [selectedId, setSelectedId] = useState<string | null>(() => context?.navigation.location.surface.selections[listKey] || null);
  const hasFavorite = Boolean(onToggleFavorite);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const rows = useCollectionRows(scrollerRef, tracks.length, windowed && scrollable && !onReorder, compact ? 34 : 36,
    context?.navigation.location.surface.scrolls[`tracks:${listKey}`]?.top);
  const previousOrder = useRef(orderKey);
  useLayoutEffect(() => {
    if (previousOrder.current !== orderKey) rows.reset();
    previousOrder.current = orderKey;
  }, [orderKey]);
  const pendingDrag = useRef<{ id: string; row: HTMLElement; pointerId: number; x: number; y: number } | null>(null);
  const draggedId = useRef<string | null>(null), dropTarget = useRef<string | null>(null);
  const suppressClick = useRef(false);
  const touchTap = useRef<{ id: number; trackId: string; x: number; y: number; valid: boolean; released: boolean } | null>(null);
  const lastTouchPlayback = useRef<string | null>(null);
  function column(label: string, field: CollectionTrackSortField) {
    if (!sort || !onSortChange) return <span>{label}</span>;
    const current = sort.field === field;
    const next = nextCollectionTrackSort(sort, field);
    const direction = next.direction === "ascending" ? "升序" : "降序";
    const name = field === "position" ? "原始顺序" : label;
    return <Button variant="ghost" size="sm" className="collection-sort" aria-pressed={current}
      data-sort-field={field}
      data-collection-focus={"sort:" + listKey + ":" + field}
      aria-label={current ? name + "，当前" + (sort.direction === "ascending" ? "升序" : "降序") + "，切换为" + direction : "按" + name + direction + "排列"}
      onClick={() => { onSortChange(next); rows.reset(); }}>
      {field === "favorite" ? <Heart size={13} fill={current ? "currentColor" : "none"} /> : label}{current && (sort.direction === "ascending" ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
    </Button>;
  }
  const pointerDrag = usePinDrag(scrollerRef, {
    ghostClassName: "collection-track-drag-ghost",
    onStart: id => { draggedId.current = id; suppressClick.current = true; },
    onMove: (x, y) => {
      const area = scrollerRef.current;
      if (!area) return;
      const rect = area.getBoundingClientRect();
      const inside = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      if (inside && y < rect.top + 24) area.scrollTop -= 12;
      if (inside && y > rect.bottom - 24) area.scrollTop += 12;
      const rows = [...area.querySelectorAll<HTMLElement>(".collection-track-row")];
      const target = inside ? rows.find(row => { const r = row.getBoundingClientRect(); return y >= r.top && y < r.bottom; }) : null;
      dropTarget.current = target?.dataset.collectionAnchor || null;
      rows.forEach(row => row.classList.toggle("is-drop-target", row === target && row.dataset.collectionAnchor !== draggedId.current));
    },
    onEnd: commit => {
      if (commit && draggedId.current && dropTarget.current) onReorder?.(draggedId.current, dropTarget.current);
      scrollerRef.current?.querySelectorAll(".is-drop-target").forEach(row => row.classList.remove("is-drop-target"));
      draggedId.current = null; dropTarget.current = null; pendingDrag.current = null;
    },
  });

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    touchTap.current = null;
    lastTouchPlayback.current = null;
    if (onReorder && event.altKey && !event.ctrlKey && !event.metaKey && ["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      const target = tracks[index + (event.key === "ArrowUp" ? -1 : 1)];
      if (target) onReorder(tracks[index].id, target.id);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const next = event.key === "ArrowDown" ? Math.min(index + 1, tracks.length - 1)
      : event.key === "ArrowUp" ? Math.max(index - 1, 0)
      : event.key === "Home" ? 0
      : event.key === "End" ? tracks.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const rowId = rowIds?.[next] ?? tracks[next].id;
    setSelectedId(rowId);
    rows.reveal(next, `track:${listKey}:${rowId}`);
  }

  const trackRows = tracks.length === 0 ? <p className="collection-empty">{emptyText}</p> : tracks.slice(rows.start, rows.end).map((track, offset) => {
    const index = rows.start + offset;
    const rowId = rowIds?.[index] ?? track.id;
    const playing = rowIds ? rowId === activeRowId : track.id === activeTrackId;
    const favorite = favoriteTrackIds?.has(track.id) ?? false;
    const duration = track.duration_seconds;
    const number = numberMode === "album" ? Number.isInteger(track.track_number) && (track.track_number ?? -1) >= 0 ? track.track_number : null
      : (trackPositions?.get(rowId) ?? index) + 1;
    const artist = context?.index.artistsByName.get(track.artist);
    const album = context?.index.albumByTrackId.get(track.id);
    return (
      <div key={rowId} data-queue-entry-id={rowIds ? rowId : undefined} role="listitem" aria-posinset={index + 1} aria-setsize={tracks.length} data-collection-anchor={rowId} data-touch-menu
        className={`collection-track-row${selectedId === rowId ? " selected" : ""}${playing ? " playing" : ""}`}
        onContextMenu={(event) => {
          if (touchTap.current) touchTap.current.valid = false;
          onContextMenu(event, track);
        }}>
        <button type="button" className="collection-track-main"
          aria-keyshortcuts={onReorder ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
          onDragStart={event => event.preventDefault()}
          onPointerDown={event => {
            suppressClick.current = false;
            lastTouchPlayback.current = null;
            touchTap.current = event.pointerType === "touch" && event.isPrimary && event.button === 0
              ? { id: event.pointerId, trackId: rowId, x: event.clientX, y: event.clientY, valid: true, released: false } : null;
            if (onReorder && event.button === 0 && event.pointerType !== "touch") pendingDrag.current = {
              id: track.id, row: event.currentTarget.parentElement!, pointerId: event.pointerId, x: event.clientX, y: event.clientY,
            };
          }}
          data-collection-focus={`track:${listKey}:${rowId}`}
          aria-pressed={selectedId === rowId}
          aria-current={playing ? "true" : undefined}
          title={`${track.title} · ${track.artist} · ${track.album}`}
          onClick={(event) => {
            if (suppressClick.current && event.detail > 0) { suppressClick.current = false; return; }
            suppressClick.current = false;
            const tap = touchTap.current;
            touchTap.current = null;
            if (tap && (!tap.valid || !tap.released || tap.trackId !== rowId)) return;
            setSelectedId(rowId);
            if (tap) {
              lastTouchPlayback.current = rowId;
              onPlay(track, playbackTracks || tracks);
              return;
            }
            // Native keyboard/assistive activation emits a click with detail 0.
            if (event.detail === 0) onPlay(track, playbackTracks || tracks);
          }}
          onDoubleClick={() => { if (lastTouchPlayback.current !== rowId) onPlay(track, playbackTracks || tracks); }}
          onKeyDown={(event) => navigate(event, index)}>
          <span className="collection-track-number" aria-label={playing ? "当前曲目" : undefined}>
            {playing && numberMode !== "album" && !trackPositions ? <Play size={11} fill="currentColor" /> : number === null ? "—" : String(number).padStart(2, "0")}
          </span>
          <strong>{track.title}</strong>
        </button>
        {!compact && <>
          <span className="collection-track-artist" title={track.artist}>{artist ? <CollectionLink entity={artistReference(artist)}
            focusKey={`artist:${listKey}:${rowId}`}>{track.artist}</CollectionLink> : track.artist}</span>
          <span className="collection-track-album" title={track.album}>{album ? <CollectionLink entity={albumReference(album)}
            focusKey={`album:${listKey}:${rowId}`}>{track.album}</CollectionLink> : track.album}</span>
          {showGenre && <span className="collection-track-genre" title={collectionGenreNames(track).join(" / ") || "未知流派"}>
            {collectionGenreNames(track).join(" / ") || "未知流派"}
          </span>}
        </>}
        <span className="collection-track-duration">{duration && Number.isFinite(duration) && duration > 0 ? formatTime(duration) : "—"}</span>
        <div className="collection-track-actions">{context && <button type="button" className="collection-track-info" aria-label={`查看歌曲 ${track.title}`}
          data-collection-focus={`info:${listKey}:${rowId}`} onClick={() => context.open({ kind: "track", id: track.id })}>
          <Info size={15} />
        </button>}
        {onToggleFavorite && <button type="button"
          className={`collection-track-favorite${favorite ? " active" : ""}`}
          aria-label={`${favorite ? "取消喜欢" : "喜欢"} ${track.title}`}
          aria-pressed={favorite}
          data-collection-focus={`favorite:${listKey}:${rowId}`}
          onClick={() => onToggleFavorite(track)}>
          <Heart size={15} fill={favorite ? "currentColor" : "none"} />
        </button>}</div>
      </div>
    );
  });

  return (
    <section className={`collection-track-list${compact ? " is-compact" : ""}${hasFavorite ? " has-favorite" : ""}${context ? " has-details" : ""}${showGenre && !compact ? " has-genre" : ""}`} aria-label={label}
      data-collection-list={listKey} data-collection-selection={selectedId || undefined}>
      {!compact && (
        <div className="collection-track-head" aria-hidden={onSortChange ? undefined : true}>
          {trackPositions ? column("#", "position") : <span>#</span>}{column("歌曲", "title")}{column("艺术家", "artist")}{column("专辑", "album")}
          {showGenre && column("流派", "genre")}{column("时长", "duration")}
          <div className="collection-track-head-actions">{hasFavorite && sort && onSortChange && column("喜欢", "favorite")}</div>
        </div>
      )}
      <div ref={scrollerRef} className="collection-track-scroll" role="list" data-collection-scroll={scrollable ? `tracks:${listKey}` : undefined}
        onPointerMove={event => {
          const tap = touchTap.current;
          if (tap?.id === event.pointerId && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) >= 8) tap.valid = false;
          const pending = pendingDrag.current;
          if (pending && !draggedId.current && Math.hypot(event.clientX - pending.x, event.clientY - pending.y) >= 8) {
            pointerDrag.begin(pending.id, pending.row, pending.pointerId, pending.x, pending.y);
          }
          pointerDrag.move(event);
        }}
        onPointerUp={event => {
          const tap = touchTap.current;
          if (tap?.id === event.pointerId) {
            tap.released = true;
            if (Math.hypot(event.clientX - tap.x, event.clientY - tap.y) >= 8) tap.valid = false;
          }
          pointerDrag.release(event); pendingDrag.current = null;
        }}
        onPointerCancel={() => { if (touchTap.current) touchTap.current.valid = false; pointerDrag.cancel(); pendingDrag.current = null; }}
        onLostPointerCapture={pointerDrag.cancel}>
        {rows.virtual ? <div className="collection-track-window" style={{ paddingTop: rows.top, paddingBottom: rows.bottom, overflowAnchor: "none" }}>
          {trackRows}
        </div> : trackRows}
      </div>
    </section>
  );
}
