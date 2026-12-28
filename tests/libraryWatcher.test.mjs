import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

const hookSource = readFileSync("src/hooks/useLibraryWatcher.ts", "utf8");
const appSource = [
  "src/app/podcastPlaybackSettings.ts",
  "src/hooks/useNavigation.ts",
  "src/hooks/useMusicLibrary.ts",
  "src/hooks/usePodcastPlayback.ts",
  "src/hooks/usePlaybackControls.ts",
  "src/hooks/useAudioEngine.ts",
  "src/hooks/usePlaylists.ts",
  "src/App.tsx",
].map((path) => readFileSync(path, "utf8")).join("\n");
const rustSource = readFileSync("src-tauri/src/library.rs", "utf8");

test("library watcher is recursive, filtered, and frontend-debounced", () => {
  assert.ok(rustSource.includes("watcher.watch(&path, RecursiveMode::Recursive)"));
  assert.ok(rustSource.includes("should_refresh_library(&event)"));
  assert.ok(hookSource.includes('listen<LibraryFilesChanged>("library-files-changed"'));
  assert.ok(hookSource.includes("const LIBRARY_REFRESH_DEBOUNCE_MS = 800"));
  assert.ok(hookSource.includes('invoke("watch_music_folders"'));
});

test("automatic scans serialize bursts and ignore results for stale folder sets", () => {
  assert.ok(appSource.includes("scanInFlightRef.current"));
  assert.ok(appSource.includes("queuedScanRef.current"));
  assert.ok(appSource.includes("requestedFolders === currentFolders"));
  assert.ok(appSource.includes('setScanNote(automatic ? "检测到文件变化，正在同步" : "正在扫描")'));
});

test("automatic scans do not reload an unchanged active audio file", () => {
  assert.ok(appSource.includes("playbackSourceKey(activePlayback.track)"));
  assert.ok(appSource.includes("}, [activePlaybackSourceKey, unavailableMusicTrackId]);"));
  assert.ok(!appSource.includes("}, [activePlayback]);"));
  assert.ok(!appSource.includes("}, [activeTrack]);"));
});

test("watcher subscribes before replay on both document restore and cancelled detach", async () => {
  await build({
    stdin: { contents: `
      export { useLibraryWatcher } from "./src/hooks/useLibraryWatcher";
      export { suspendNativeEvents } from "./src/app/nativeEvents";
    `, resolveDir: process.cwd() },
    outfile: ".tmp/library-tests/watcher.mjs", bundle: true, platform: "browser", format: "esm",
    external: ["react"], define: { "import.meta.env.DEV": "false" },
  });
  const { useLibraryWatcher, suspendNativeEvents } = await import("../.tmp/library-tests/watcher.mjs");
  const dom = new JSDOM('<div id="root"></div>');
  const { window } = dom, { document } = window;
  const log = [], refreshed = [];
  let listener, flush;
  window.__ZONE_RESUME__ = true;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    transformCallback: callback => callback,
    async invoke(name, args) {
      log.push(name);
      if (name === "plugin:event|listen") { listener = args.handler; return 1; }
      if (name === "plugin:event|unlisten") listener = undefined;
      if (name === "watch_music_folders") {
        assert.deepEqual(args.folders, ["music"]);
        listener({ payload: { paths: ["music/song.wav"], fullScan: false } });
      }
    },
  };
  window.setTimeout = callback => { flush = callback; return 1; };
  window.clearTimeout = () => { flush = null; };
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.querySelector("#root"));
  function View({ enabled }) {
    useLibraryWatcher([{ path: "music" }], enabled, paths => refreshed.push(paths));
    return null;
  }
  try {
    await act(async () => root.render(React.createElement(View, { enabled: false })));
    assert.deepEqual(log, []);
    await act(async () => root.render(React.createElement(View, { enabled: true })));
    const resume = await suspendNativeEvents();
    assert.equal(listener, undefined);
    await resume();
    assert.deepEqual(log, ["plugin:event|listen", "watch_music_folders", "plugin:event|unlisten",
      "plugin:event|listen", "watch_music_folders"]);
    flush();
    assert.deepEqual(refreshed, [["music/song.wav"]]);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  }
  assert.equal(listener, undefined);
});
