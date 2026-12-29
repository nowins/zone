import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { build } from "esbuild";

await build({ entryPoints: ["src/components/CollectionTrackList.tsx", "src/components/CollectionAlbumTile.tsx", "src/views/LibraryView.tsx"],
  outdir: ".tmp/collection-tests", outbase: "src", bundle: true, packages: "external", format: "esm", platform: "browser", logLevel: "silent" });
const { CollectionTrackList } = await import("../.tmp/collection-tests/components/CollectionTrackList.js");
const { CollectionAlbumTile } = await import("../.tmp/collection-tests/components/CollectionAlbumTile.js");
const { LibraryView } = await import("../.tmp/collection-tests/views/LibraryView.js");
const dom = new JSDOM('<body><div id="root"></div></body>');
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "KeyboardEvent", "MouseEvent"]) globalThis[key] = dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
HTMLElement.prototype.scrollIntoView = function () {};
const h = React.createElement;
const { buildCollectionIndex } = await import("../.tmp/visualizer-tests/utils/collectionEntities.js");
const tracks = [
  { id: "a", title: "白日梦蓝", artist: "刺猬", album: "白日梦蓝", duration_seconds: 200 },
  { id: "b", title: "我要如何不想他", artist: "蔡琴", album: "不悔", duration_seconds: null },
  { id: "c", title: "很长的歌曲名称用于验证完整提示", artist: "刺猬", album: "白日梦蓝", duration_seconds: 295 },
].map((track, index) => ({ ...track, file_name: `${index + 1}.mp3`, path: `${index + 1}.mp3`, extension: "mp3" }));
async function mount(t, element) {
  const root = createRoot(document.getElementById("root"));
  await act(async () => root.render(h(React.StrictMode, null, element)));
  t.after(async () => { await act(async () => root.unmount()); });
  return root;
}
async function click(element, detail = 1, type = "click") {
  await act(async () => element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail })));
}
const mainRows = () => [...document.querySelectorAll(".collection-track-main")];

async function pointer(node, type, x = 20, y = 20, pointerType = 'touch') {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
  Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: pointerType }, isPrimary: { value: true } });
  await act(() => node.dispatchEvent(event));
}

test("touch taps play once with the browsing source while scrolling, cancellation and long press do not play", async t => {
  const played = [], contexts = [], source = [tracks[2], tracks[1]];
  await mount(t, h(CollectionTrackList, { tracks, playbackTracks: source, activeTrackId: null,
    onPlay: (...args) => played.push(args), onContextMenu: (_, track) => contexts.push(track.id) }));
  const row = mainRows()[1];
  await pointer(row, 'pointerdown'); await pointer(row, 'pointerup'); await click(row);
  assert.deepEqual(played, [[tracks[1], source]]);
  await click(row, 2, 'dblclick');
  assert.equal(played.length, 1, 'compatibility double-click cannot replay a touch tap');
  await pointer(row, 'pointerdown'); await pointer(row, 'pointermove', 20, 38); await pointer(row, 'pointerup', 20, 38); await click(row);
  await pointer(row, 'pointerdown'); await pointer(row, 'pointercancel'); await click(row);
  await pointer(row, 'pointerdown'); await click(row, 1, 'contextmenu'); await pointer(row, 'pointerup'); await click(row);
  assert.equal(played.length, 1);
  assert.deepEqual(contexts, ['b']);
  await pointer(row, 'pointerdown', 20, 20, 'mouse'); await pointer(row, 'pointerup', 20, 20, 'mouse'); await click(row);
  assert.equal(played.length, 1, 'mouse click still selects');
  await click(row, 2, 'dblclick');
  assert.equal(played.length, 2);
});

test("collection rows separate selection, playback and favorite actions", async t => {
  const played = [], favorites = [];
  await mount(t, h(CollectionTrackList, { tracks, activeTrackId: "a", activeQueueEntryId:"a-0", onPlay: (...args) => played.push(args),
    onContextMenu() {}, favoriteTrackIds: new Set(["a"]), onToggleFavorite: track => favorites.push(track.id) }));
  await click(mainRows()[1]);
  assert.equal(played.length, 0);
  assert.equal(mainRows()[1].getAttribute("aria-pressed"), "true");
  assert.equal(mainRows()[0].getAttribute("aria-current"), "true");
  assert.equal(mainRows()[1].getAttribute("aria-current"), null);
  await click(mainRows()[1], 2, "dblclick");
  assert.deepEqual(played, [[tracks[1], tracks]]);
  await click(mainRows()[2], 0);
  assert.deepEqual(played[1], [tracks[2], tracks]);
  await click(document.querySelector(".collection-track-favorite"));
  assert.deepEqual(favorites, ["a"]);
  assert.equal(played.length, 2);
  assert.equal(document.querySelectorAll(".collection-track-duration")[0].textContent, "3:20");
  assert.equal(document.querySelectorAll(".collection-track-duration")[1].textContent, "—");
  assert.ok(mainRows()[2].title.includes(tracks[2].title));
});

test("arrow and boundary keys move focus without starting playback", async t => {
  let played = 0;
  await mount(t, h(CollectionTrackList, { tracks, activeTrackId: null, onPlay: () => played++, onContextMenu() {} }));
  mainRows()[0].focus();
  for (const [key, expected] of [["ArrowDown", 1], ["End", 2], ["ArrowDown", 2], ["Home", 0], ["ArrowUp", 0]]) {
    await act(async () => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
    assert.equal(document.activeElement, mainRows()[expected]);
    assert.equal(document.activeElement.getAttribute("aria-pressed"), "true");
  }
  assert.equal(played, 0);
});

test("album tiles expose independent keyboard selection, details and playback without cover tooltips", async t => {
  let selected = 0, played = 0, details = 0;
  await mount(t, h(CollectionAlbumTile, { name: "专辑", artist: "艺术家", index: 0, selected: false,
    onSelect: () => selected++, onPlay: () => played++, onDetails: () => details++, onContextMenu() {} }));
  assert.equal(document.querySelector(".collection-album-select").title, "");
  assert.equal(document.querySelector(".collection-album-select").getAttribute("aria-label"), "专辑 · 艺术家");
  await click(document.querySelector(".collection-album-select"), 0);
  assert.equal(selected, 1); assert.equal(played, 0);
  await click(document.querySelector(".album-play"), 0);
  assert.equal(played, 1); assert.equal(selected, 1);
  await click(document.querySelector('[aria-label="查看专辑 专辑"]'), 0);
  assert.equal(details, 1); assert.equal(selected, 1); assert.equal(played, 1);
  assert.equal(document.querySelector("button button"), null);
});

test("collection sources stay intact but current queue selection is cursor-only", async t => {
  const played = [], queuePlayed = [], playedAll = [], contexts = [];
  const albumTracks = [tracks[0], tracks[2]];
  const props = {
    index: buildCollectionIndex(tracks), tracks, libraryTracks: tracks, albums: [{ key: "album", album: "白日梦蓝", artist: "刺猬", tracks: albumTracks }],
    artists: [{ artist: "刺猬", tracks: albumTracks }], queueEntries: ["b", "a"].map((trackId,index)=>({entryId:trackId+"-"+index,trackId})), activeTrackId: "b", activeQueueEntryId:"b-0",
    selectedAlbumKey: "album", selectedArtistName: "刺猬", selectedPlaylistId: "now",
    playlists: [{ id: "custom", name: "Custom", trackIds: [tracks[2].id, tracks[0].id] }], trackActivity: {}, favoriteTrackIds: new Set(),
    onOpen() {}, onSelectAlbum() {}, onSelectPlaylist() {}, onCreatePlaylist() {}, onEditSmartPlaylist() {}, onRefreshSmartPlaylist() {}, onToggleFavorite() {},
    onPlay: (...args) => played.push(args), onPlayQueueTrack: (...args) => queuePlayed.push(args), onPlayTracks: items => playedAll.push(items), onContextMenu: (_, payload) => contexts.push(payload),
  };
  const root = await mount(t, null);
  for (const [view, playlistId, expected] of [
    ["songs", "now", [tracks[0], tracks[2], tracks[1]]],
    ["playlists", "now", [tracks[1], tracks[0]]],
    ["playlists", "custom", [tracks[2], tracks[0]]],
  ]) {
    await act(async () => root.render(h(React.StrictMode, null, h(LibraryView, {
      ...props, key: view + playlistId, view, selectedPlaylistId: playlistId,
    }))));
    const before = played.length, beforeQueue = queuePlayed.length;
    const cursorOnly = view === "playlists" && playlistId === "now";
    await click(mainRows()[0]);
    assert.equal(played.length, before, view);
    assert.equal(queuePlayed.length, beforeQueue, view);
    await click(mainRows()[0], 0);
    if (cursorOnly) {
      assert.equal(played.length, before);
      assert.deepEqual(queuePlayed.at(-1), [{entryId:expected[0].id+"-0",trackId:expected[0].id}], "existing queue item selects its occurrence only");
    } else {
      assert.equal(queuePlayed.length, beforeQueue);
      assert.deepEqual(played.at(-1), [expected[0], expected], view);
    }
    await click(mainRows()[0], 1, "contextmenu");
    assert.deepEqual(contexts.at(-1).playbackTracks, expected, view);
    if (view === "playlists") assert.equal(contexts.at(-1).playlistId, playlistId);
    if (view === "playlists") {
      const sourceCount=playedAll.length,occurrenceCount=queuePlayed.length;
      await click(document.querySelector(".playlist-header-actions button:first-child"),0);
      if (cursorOnly) {
        assert.equal(playedAll.length,sourceCount,"Play All in the existing queue is not a new source");
        assert.equal(queuePlayed.length,occurrenceCount+1);
        assert.deepEqual(queuePlayed.at(-1),[{entryId:"b-0",trackId:"b"}]);
      } else {
        assert.equal(playedAll.length,sourceCount+1);
        assert.deepEqual(playedAll.at(-1),expected);
      }
    }
  }
});

test("an empty queue retains its heading, with a disabled play action and no fabricated duration", async t => {
  await mount(t, h(LibraryView, { view: "playlists", index: buildCollectionIndex([]), playlists: [], queueEntries: [].map((trackId,index)=>({entryId:trackId+"-"+index,trackId})),
    selectedPlaylistId: "now", activeTrackId: null, favoriteTrackIds: new Set(), trackActivity: {},
    onPlay() {}, onPlayQueueTrack() {}, onPlayTracks() {}, onContextMenu() {}, onToggleFavorite() {}, onCreatePlaylist() {} }));
  assert.equal(document.querySelector(".playlist-heading h2").textContent, "正在播放");
  assert.equal(document.querySelector(".playlist-header-actions button").disabled, true);
  assert.equal(mainRows().length, 0);
  assert.equal(document.querySelector(".collection-empty").textContent, "暂无歌曲");
  assert.ok(!document.querySelector(".playlist-heading").textContent.includes("分钟"));
});

test("smart playlist header actions retain the selected rules and resolved playback source", async t => {
  const edited = [], refreshed = [], played = [];
  const playlist = { id: "smart", name: "刺猬精选", kind: "smart", description: "我的规则", excludedTrackIds: [],
    smart: { match: "all", rules: [{ id: "artist", field: "artist", operator: "equals", value: "刺猬" }],
      order: "title", limitKind: "tracks", limitValue: 20, maxPerArtist: 20, maxPerAlbum: 20,
      preferFavorites: false, avoidSkipped: false, rotateDaily: false, rotationSeed: 0 } };
  await mount(t, h(LibraryView, { view: "playlists", index: buildCollectionIndex(tracks), playlists: [playlist], queueEntries: [].map((trackId,index)=>({entryId:trackId+"-"+index,trackId})),
    selectedPlaylistId: "smart", activeTrackId: null, favoriteTrackIds: new Set(), trackActivity: {},
    onPlay() {}, onPlayTracks: items => played.push(items), onContextMenu() {}, onToggleFavorite() {}, onCreatePlaylist() {},
    onEditSmartPlaylist: id => edited.push(id), onRefreshSmartPlaylist: id => refreshed.push(id) }));
  const [play, edit, refresh] = document.querySelectorAll(".playlist-header-actions button");
  await click(play); await click(edit); await click(refresh);
  assert.equal(played.length, 1);
  assert.deepEqual(new Set(played[0].map(track => track.id)), new Set(["a", "c"]));
  assert.deepEqual(edited, ["smart"]);
  assert.deepEqual(refreshed, ["smart"]);
  assert.match(document.querySelector(".playlist-heading").textContent, /2 首歌曲 · 9 分钟/);
});
