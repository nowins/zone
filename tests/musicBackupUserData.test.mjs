import assert from "node:assert/strict";
import test from "node:test";
import { collectMusicBackupUserData } from "../.tmp/visualizer-tests/utils/musicBackupUserData.js";

function storage(entries) {
  const data = new Map(Object.entries(entries).map(([key, value]) => [key, JSON.stringify(value)]));
  return { data, getItem: key => data.get(key) ?? null };
}

test("music backup preserves explicit lyric choices and the selected online candidate without unrelated caches or podcast settings", () => {
  const bound = { id: "qq:123", providerId: "qq", title: "歌", content: "[00:01]歌词" };
  const saved = storage({
    "zone-local-lyrics-v1": {
      bindings: { local: "D:\\歌词\\手动.lrc" }, providerBindings: { online: "provider:qq:123" },
      queryOverrides: { online: { title: "修正歌名", artist: "歌手", album: "专辑", updatedAt: 10 } },
      cache: { local: { document: "derived parser cache" } },
      remoteCache: { online: { queryKey: "query", providerKey: "providers", updatedAt: 10, candidates: [bound, { id: "other", content: "unused" }] }, auto: { candidates: [{ id: "automatic" }] } },
    },
    "zone-lyrics-timing-v1": { "online|provider:qq:123": { offsetMs: -500, updatedAt: 12 } },
    "zone-lyrics-display-v1": { fontSize: "large", showTranslation: false },
    "zone-lyrics-providers-v1": [{ id: "qq", enabled: true, priority: 10, timeoutMs: 8000 }],
    "zone-metadata-providers-v1": { "netease-music": false },
    "zone-podcast-playback-v1": { private: true },
  });
  const before = [...saved.data];
  const result = collectMusicBackupUserData(saved);
  const lyrics = result["zone-local-lyrics-v1"];
  assert.deepEqual(lyrics.bindings, { local: "D:\\歌词\\手动.lrc" });
  assert.equal(lyrics.providerBindings.online, "provider:qq:123");
  assert.equal(lyrics.queryOverrides.online.title, "修正歌名");
  assert.deepEqual(lyrics.remoteCache.online.candidates, [bound]);
  assert.deepEqual(lyrics.cache, {});
  assert.equal(lyrics.remoteCache.auto, undefined);
  assert.equal(result["zone-lyrics-timing-v1"]["online|provider:qq:123"].offsetMs, -500);
  assert.equal(result["zone-metadata-providers-v1"]["netease-music"], false);
  assert.equal(result["zone-podcast-playback-v1"], undefined);
  assert.deepEqual([...saved.data], before);
});

test("incomplete manual bindings, invalid calibrations and unreadable storage stop backup instead of dropping user records", () => {
  for (const entries of [
    { "zone-local-lyrics-v1": { providerBindings: { song: "provider:missing" }, remoteCache: {} } },
    { "zone-local-lyrics-v1": { bindings: { song: 42 } } },
    { "zone-lyrics-timing-v1": { song: { offsetMs: 6000 } } },
    { "zone-lyrics-timing-v1": { song: { offsetMs: 125 } } },
    { "zone-lyrics-display-v1": [] },
  ]) assert.throws(() => collectMusicBackupUserData(storage(entries)), /无法完整备份/);
  assert.throws(() => collectMusicBackupUserData({ getItem: () => "broken" }), /无法完整备份/);
  assert.throws(() => collectMusicBackupUserData({ getItem: () => { throw new Error("denied"); } }), /无法完整备份/);
  assert.deepEqual(collectMusicBackupUserData(storage({})), {});
});
