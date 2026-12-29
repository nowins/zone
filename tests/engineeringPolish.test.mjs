import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const audioEngine = readFileSync("src/hooks/useAudioEngine.ts", "utf8");
const glow = readFileSync("src/components/AudioGlowCanvas.tsx", "utf8");
const mosaic = readFileSync("src/components/NowPlayingMosaicCanvas.tsx", "utf8");
const wall = readFileSync("src/utils/nowPlayingWall.ts", "utf8");
const hotkeys = readFileSync("src/hooks/useAppHotkeys.ts", "utf8");
const app = readFileSync("src/App.tsx", "utf8");
const lib = readFileSync("src-tauri/src/lib.rs", "utf8");
const settings = readFileSync("src/views/SettingsView.tsx", "utf8");
const menu = readFileSync("src/components/ContextMenu.tsx", "utf8");
const worker = readFileSync("src-tauri/src/music/worker.rs", "utf8");
const pcm = readFileSync("src-tauri/src/music/pcm.rs", "utf8");

test("visualizer sampling pauses when document is hidden", () => {
  assert.ok(audioEngine.includes("visibilitychange"));
  assert.ok(audioEngine.includes("isVisualizerSurfaceActive"));
  assert.ok(glow.includes("visibilitychange"));
  assert.ok(mosaic.includes("visibilitychange"));
});

test("canvas frame loops restart after the StrictMode cleanup cycle", () => {
  const clearsCancelledFrame = /cancelAnimationFrame\(frameRef\.current\);[\s\S]{0,80}frameRef\.current = null;/;
  assert.match(glow, clearsCancelledFrame);
  assert.match(mosaic, clearsCancelledFrame);
});

test("cover selection prefers artist art and bounds image cache", () => {
  assert.ok(wall.includes("pickCoverCandidates"));
  assert.ok(mosaic.includes("MAX_IMAGE_CACHE"));
});

test("app hotkeys cover transport basics and ignore editable targets", () => {
  assert.ok(hotkeys.includes("isEditableTarget"));
  assert.ok(hotkeys.includes("onTogglePlay"));
  assert.ok(hotkeys.includes("onPrevious"));
  assert.ok(hotkeys.includes("onNext"));
  assert.ok(app.includes("useAppHotkeys"));
});

test("system tray emits frontend transport events", () => {
  assert.ok(lib.includes("setup_system_tray"));
  assert.ok(lib.includes("zone://tray-toggle"));
  assert.ok(app.includes("zone://tray-toggle"));
});

test("smart dj polish includes dislike action and feature progress", () => {
  assert.ok(menu.includes("SmartDJ 不喜欢这首"));
  assert.ok(settings.includes("听感分析"));
  assert.ok(settings.includes("musicAnalyzeFeatures"));
  assert.ok(app.includes("dislikeSmartDjTrack"));
});

test("background acoustic feature worker decodes the authorized file and guards late publication", () => {
  assert.match(pcm, /fn summarize_pcm_from_file\(file:\s*std::fs::File/);
  assert.match(pcm, /MediaSourceStream::new\(Box::new\(file\)/);
  assert.doesNotMatch(pcm, /File::open\(path\)/, "PCM decoder must not reopen a stale path");
  assert.match(worker, /open_registered_source\(connection,&track_id/);
  assert.match(worker, /source\.file\.try_clone\(\)\.ok\(\)[\s\S]*summarize_pcm_from_file/);
  assert.match(worker, /source\.still_current\(&tx\)[\s\S]*continue;[\s\S]*analyze_and_store_track_with_pcm/, "late analysis cannot publish after source revocation");
  assert.ok(worker.includes("start_feature_worker"));
  assert.ok(worker.includes("feature-status-changed"));
  assert.ok(lib.includes("start_feature_worker"));
});


test("close-to-tray setting and titlebar hide path exist", () => {
  const settings = readFileSync("src/views/SettingsView.tsx", "utf8");
  const titlebar = readFileSync("src/components/Titlebar.tsx", "utf8");
  const playbackSettings = readFileSync("src/app/playbackSettings.ts", "utf8");
  const appSource = readFileSync("src/App.tsx", "utf8");
  const capabilities = readFileSync("src-tauri/capabilities/default.json", "utf8");
  assert.ok(playbackSettings.includes("closeToTray"));
  assert.ok(settings.includes("关闭到托盘"));
  assert.ok(titlebar.includes("closeToTray"));
  assert.ok(titlebar.includes("appWindow.hide()"));
  assert.ok(titlebar.includes("appWindow.destroy()"), "real exit must not soft-fail when tray mode is off");
  assert.ok(appSource.includes("if (!closeToTray)"), "close interceptor must not stay armed after tray mode is disabled");
  assert.ok(capabilities.includes("core:window:allow-destroy"));
  assert.ok(capabilities.includes("core:window:allow-hide"));
});

test("system media keys map play/pause/previous/next and debounce repeats", () => {
  const smtc = readFileSync("src-tauri/src/system_media/windows_impl/smtc.rs", "utf8");
  const systemMedia = readFileSync("src/hooks/useSystemMedia.ts", "utf8");
  assert.ok(smtc.includes("SystemMediaTransportControlsButton::Play"));
  assert.ok(smtc.includes("SystemMediaTransportControlsButton::Pause"));
  assert.ok(smtc.includes("SystemMediaTransportControlsButton::Previous"));
  assert.ok(smtc.includes("SystemMediaTransportControlsButton::Next"));
  assert.ok(systemMedia.includes("lastCommandRef"));
  assert.match(systemMedia, /\["toggle", "previous", "next", "favorite"\]\.includes\(payload\.action\)/);
  assert.match(systemMedia, /previous\?\.action === payload\.action/);
});
