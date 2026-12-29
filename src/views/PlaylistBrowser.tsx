import { useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { Heart, ListMusic, MoreHorizontal, Play, Plus, RefreshCw, SlidersHorizontal, Sparkles } from "lucide-react";
import { DEFAULT_PLAYLIST_ID } from "../constants";
import { Button } from "../components/Button";
import { Cover } from "../components/Cover";
import { CollectionTrackList } from "../components/CollectionTrackList";
import { useCollectionContext } from "../components/CollectionContext";
import { useCollectionPanelMotion } from "../hooks/useCollectionPivot";
import { isSmartPlaylist, resolvePlaylistTracks } from "../utils/smartPlaylist";
import { initialCollectionBrowser, sortCollectionTracks, type CollectionTrackSort } from "../utils/collectionBrowser";
import type { ContextPayload, Playlist, QueueEntry, Track, TrackActivityMap } from "../types";

const originalOrder: CollectionTrackSort = { field: "position", direction: "ascending" };

export function PlaylistBrowser({
  playlists,
  selectedPlaylistId,
  tracks,
  queueEntries,
  activeTrackId,
  activeQueueEntryId,
  onSelectPlaylist,
  onCreatePlaylist,
  onPlay,
  onPlayQueueTrack,
  onPlayTracks,
  onEditSmartPlaylist,
  onRefreshSmartPlaylist,
  onContextMenu,
  favoriteTrackIds,
  onToggleFavorite,
  activity,
  onReorderPlaylist,
}: {
  playlists: Playlist[];
  selectedPlaylistId: string;
  tracks: Track[];
  queueEntries: QueueEntry[];
  activeQueueEntryId: string | null;
  activeTrackId: string | null;
  onSelectPlaylist: (id: string) => void;
  onCreatePlaylist: () => void;
  onPlay: (track: Track, sourceTracks?: Track[]) => void;
  onPlayQueueTrack: (entry: QueueEntry) => void;
  onPlayTracks: (tracks: Track[]) => void;
  onEditSmartPlaylist: (playlistId: string) => void;
  onRefreshSmartPlaylist: (playlistId: string) => void;
  onContextMenu: (event: MouseEvent, payload: ContextPayload) => void;
  favoriteTrackIds: ReadonlySet<string>;
  onToggleFavorite: (track: Track) => void;
  activity: TrackActivityMap;
  onReorderPlaylist?: (playlistId: string, trackId: string, targetId: string) => void;
}) {
  const context = useCollectionContext();
  const [browserFallback, setBrowserFallback] = useState(initialCollectionBrowser);
  const browser = context?.navigation.location.browser || browserFallback;
  const trackMap = useMemo(() => new Map(tracks.map((track) => [track.id, track])), [tracks]);
  // Each queue occurrence retains a row through the existing stable display
  // sort, even when two entries have the same recording metadata.
  const nowPlayingRows = useMemo(() => queueEntries.flatMap(entry => {
    const track = trackMap.get(entry.trackId);
    return track ? [{ entry, track: { ...track } }] : [];
  }), [queueEntries, trackMap]);
  const nowEntryByTrack = useMemo(() => new Map(nowPlayingRows.map(row => [row.track, row.entry])), [nowPlayingRows]);
  const entries = useMemo(() => {
    const nowPlayingTracks = nowPlayingRows.map(row => row.track);
    return [
      { id: "now", name: "正在播放", description: "当前队列", tracks: nowPlayingTracks, kind: "manual" as const, source: null, matchedCount: nowPlayingTracks.length },
      ...playlists.map((playlist) => {
        const result = resolvePlaylistTracks(playlist, tracks, { favoriteTrackIds, activity });
        const smart = isSmartPlaylist(playlist);
        const isCustomManual = !smart && playlist.id !== DEFAULT_PLAYLIST_ID;
        const playlistDescription = playlist.id === DEFAULT_PLAYLIST_ID
          ? `${result.tracks.length} 首喜欢的歌曲`
          : playlist.description || (smart ? "自动更新的智能播放列表" : "自定义播放列表");
        return {
          id: playlist.id,
          name: playlist.id === DEFAULT_PLAYLIST_ID ? "喜欢的歌曲" : playlist.name,
          description: isCustomManual ? `${result.tracks.length} 首歌曲` : playlistDescription,
          tracks: result.tracks,
          kind: smart ? "smart" as const : "manual" as const,
          source: playlist,
          matchedCount: result.matchedCount,
        };
      }),
    ];
  }, [activity, favoriteTrackIds, playlists, nowPlayingRows, trackMap, tracks]);
  const selected = entries.find((item) => item.id === selectedPlaylistId);
  const sort = browser.playlistSort[selectedPlaylistId] || originalOrder;
  const displayTracks = useMemo(() => sortCollectionTracks(selected?.tracks || [], sort, favoriteTrackIds), [selected?.tracks, sort, favoriteTrackIds]);
  const rowIds = selected?.id === "now" ? displayTracks.map(track => nowEntryByTrack.get(track)?.entryId ?? track.id) : undefined;
  const trackPositions = useMemo(() => new Map(selected?.tracks.map((track, index) => [nowEntryByTrack.get(track)?.entryId ?? track.id, index])), [selected?.tracks, nowEntryByTrack]);
  const indexRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLElement>(null);
  useCollectionPanelMotion(contentRef, selectedPlaylistId);
  if (!selected) return <div className="collection-unavailable"><h2>此播放列表已不存在</h2>
    <Button onClick={() => onSelectPlaylist(DEFAULT_PLAYLIST_ID)}>查看喜欢的歌曲</Button></div>;
  const artwork = [...new Set(selected.tracks.flatMap((track) => track.cover_path ? [track.cover_path] : []))].slice(0, 4);
  const covers = artwork.length === 4 ? artwork : artwork.slice(0, 1);
  const duration = selected.tracks.reduce((total, track) => total + (track.duration_seconds ?? 0), 0);
  const hasDuration = selected.tracks.length > 0 && selected.tracks.every((track) => Number.isFinite(track.duration_seconds) && (track.duration_seconds ?? 0) > 0);
  const fallback = selected.id === DEFAULT_PLAYLIST_ID ? <Heart size={28} />
    : selected.kind === "smart" ? <Sparkles size={28} /> : <ListMusic size={28} />;

  return (
    <div className="playlist-browser">
      <section ref={indexRef} className="playlist-list" aria-label="播放列表" data-collection-scroll="playlist-index" data-browse-roving>
        <div className="playlist-create">
          <Button className="playlist-create-button" variant="ghost" size="sm" icon={<Plus size={16} />} onClick={onCreatePlaylist}>新建播放列表</Button>
        </div>
        {entries.map((playlist, index) => (
          <button
            key={playlist.id}
            data-collection-anchor={playlist.id} data-collection-focus={`playlist:${playlist.id}`}
            className={playlist.id === selected.id ? "selected" : ""}
            aria-pressed={playlist.id === selected.id}
            tabIndex={playlist.id === selected.id ? 0 : -1}
            title={playlist.name} data-touch-menu
            onClick={() => onSelectPlaylist(playlist.id)}
            onKeyDown={event => {
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
                : event.key === "ArrowDown" ? Math.min(index + 1, entries.length - 1) : event.key === "ArrowUp" ? Math.max(index - 1, 0) : null;
              if (next === null) return;
              event.preventDefault();
              const target = [...(indexRef.current?.querySelectorAll<HTMLButtonElement>("[data-collection-focus]") || [])]
                .find(node => node.dataset.collectionAnchor === entries[next].id);
              onSelectPlaylist(entries[next].id);
              target?.focus({ preventScroll: true }); target?.scrollIntoView({ block: "nearest" });
            }}
            onContextMenu={(event) =>
              onContextMenu(event, {
                kind: "playlist",
                title: playlist.name,
                subtitle: playlist.description,
                tracks: playlist.tracks,
                playlistId: playlist.id,
                playlistKind: playlist.kind,
                queueEntryId: playlist.id === "now" ? nowEntryByTrack.get(playlist.tracks[0])?.entryId : undefined,
              })
            }
          >
            <strong>{playlist.name}</strong>
            <span className="playlist-list-description">
              {playlist.kind === "smart" && <Sparkles size={12} />}
              {playlist.description}
            </span>
          </button>
        ))}
      </section>

      <section ref={contentRef} className="playlist-content" aria-label={selected.name}>
        <div className="playlist-detail">
        <header className="playlist-heading">
          <div className="playlist-cover-grid" data-count={covers.length === 4 ? 4 : 1} aria-hidden="true">
            {covers.length > 0 ? covers.map((path) => <Cover key={path} artPath={path} label={selected.name} fallback={fallback} />)
              : <Cover label={selected.name} fallback={fallback} />}
          </div>
          <div className="playlist-heading-copy">
            <h2 title={selected.name}>{selected.name}</h2>
            <p>{selected.tracks.length} 首歌曲{hasDuration ? ` · ${Math.ceil(duration / 60)} 分钟` : ""}</p>
            {selected.kind === "smart" && <p className="playlist-matches">从 {selected.matchedCount} 首匹配歌曲中智能编排</p>}
            {selected.id !== DEFAULT_PLAYLIST_ID && selected.source?.description && <p className="playlist-description" title={selected.source.description}>{selected.source.description}</p>}
          </div>
          <div className="playlist-header-actions">
            <Button size="sm" icon={<Play size={14} fill="currentColor" />} disabled={selected.tracks.length === 0}
              onClick={() => {
                if (selected.id !== "now") return onPlayTracks(displayTracks);
                const entry = nowEntryByTrack.get(displayTracks[0]);
                if (entry) onPlayQueueTrack(entry);
              }}>播放全部</Button>
            {selected.kind === "smart" && selected.source && <>
              <Button variant="ghost" size="sm" icon={<SlidersHorizontal size={14} />} onClick={() => onEditSmartPlaylist(selected.id)}>编辑规则</Button>
              <Button variant="ghost" size="sm" icon={<RefreshCw size={14} />} onClick={() => onRefreshSmartPlaylist(selected.id)}>换一批</Button>
            </>}
            <Button size="sm" variant="ghost" icon={<MoreHorizontal size={18} />} aria-label={`${selected.name}的更多操作`}
              onClick={event => onContextMenu(event, { kind: "playlist", title: selected.name, subtitle: selected.description,
                tracks: selected.tracks, playlistId: selected.id, playlistKind: selected.kind,
                queueEntryId: selected.id === "now" ? nowEntryByTrack.get(displayTracks[0])?.entryId : undefined })}>更多</Button>
          </div>
        </header>
        <CollectionTrackList key={selected.id} listKey={`playlist:${selected.id}`} tracks={displayTracks} activeTrackId={activeTrackId}
          rowIds={rowIds} activeRowId={selected.id === "now" ? activeQueueEntryId : undefined}
          windowed trackPositions={trackPositions} sort={sort} onSortChange={nextSort => {
            const next = { ...browser, playlistSort: { ...browser.playlistSort, [selected.id]: nextSort } };
            if (context) context.navigation.patch({ browser: next }, false); else setBrowserFallback(next);
          }}
          onReorder={onReorderPlaylist && selected.source && selected.kind === "manual" && selected.id !== DEFAULT_PLAYLIST_ID && sort.field === "position" && sort.direction === "ascending"
            ? (trackId, targetId) => onReorderPlaylist(selected.id, trackId, targetId) : undefined}
          onPlay={selected.id === "now" ? track => { const entry = nowEntryByTrack.get(track); if (entry) onPlayQueueTrack(entry); } : onPlay} favoriteTrackIds={favoriteTrackIds} onToggleFavorite={onToggleFavorite}
          emptyText={selected.kind === "smart" ? "暂无匹配歌曲" : "暂无歌曲"}
          onContextMenu={(event, track) => onContextMenu(event, {
            kind: "track", title: track.title, subtitle: `${track.artist} / ${track.album}`,
            tracks: [track], playbackTracks: displayTracks, playlistId: selected.id, playlistKind: selected.kind,
            queueEntryId: nowEntryByTrack.get(track)?.entryId,
          })} />
        </div>
      </section>
    </div>
  );
}
