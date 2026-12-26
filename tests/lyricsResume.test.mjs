import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { LYRICS_NEGATIVE_CACHE_TTL_MS } from "../.tmp/visualizer-tests/utils/lyricsCache.js";

await build({
  stdin: { contents: `
    export { LYRICS_PROVIDERS } from "./src/lyrics/providers";
    export { resumeAmllLookup, snapshotAmllLookup } from "./src/lyrics/amllResume";
  `, resolveDir: process.cwd() },
  outfile: ".tmp/tray-tests/lyrics.mjs", bundle: true, format: "esm", platform: "browser",
  define: { "import.meta.env.DEV": "false" },
});

test("a replacement view reuses only successful index metadata and still scores and reads the selected source", async t => {
  const query = { title: "Synthetic signal", artist: "Fixture", album: "QA", duration: 12 };
  let indexes = 0, reads = 0, view = 0;
  const next = () => import(`../.tmp/tray-tests/lyrics.mjs?view=${++view}`);
  const search = (module, q = query) => module.LYRICS_PROVIDERS.find(p => p.id === "amll-ttml-db")
    .search(q, new AbortController().signal, 15000);
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, { url }) => {
    assert.equal(command, "request_lyrics_provider");
    if (url.endsWith("raw-lyrics-index.jsonl")) {
      indexes++;
      return JSON.stringify({ rawLyricFile: "fixture.ttml", metadata: [
        ["musicName", [query.title]], ["artists", [query.artist]], ["album", [query.album]],
      ] });
    }
    assert.ok(url.endsWith("/fixture.ttml"));
    return `<tt><body><p>fixture-${++reads}</p></body></tt>`;
  } } };
  t.after(() => { delete globalThis.window; });
  const original = await next();
  const [first] = await search(original);
  assert.ok(first);
  const snapshot = JSON.parse(JSON.stringify(original.snapshotAmllLookup()));
  assert.equal(snapshot.entries.length, 1);
  assert.ok(!JSON.stringify(snapshot).includes("fixture-1"));
  const restored = await next();
  restored.resumeAmllLookup(snapshot);
  const [again] = await search(restored);
  assert.equal(indexes, 1);
  assert.equal(reads, 2);
  assert.equal(again.id, first.id);
  assert.deepEqual(again.score, first.score);
  assert.notEqual(again.content, first.content);
  assert.equal(restored.snapshotAmllLookup().updatedAt, snapshot.updatedAt);
  const changed = await next();
  changed.resumeAmllLookup(snapshot);
  await search(changed, { ...query, duration: 15 });
  assert.equal(indexes, 2);
  for (const invalid of [
    { ...snapshot, entries: Array(5).fill(snapshot.entries[0]) },
    { ...snapshot, entries: [{ ...snapshot.entries[0], rawLyricFile: "../outside.ttml" }] },
    { ...snapshot, updatedAt: Date.now() - LYRICS_NEGATIVE_CACHE_TTL_MS },
  ]) {
    const fresh = await next();
    fresh.resumeAmllLookup(invalid);
    assert.equal(fresh.snapshotAmllLookup(), undefined);
  }
});
