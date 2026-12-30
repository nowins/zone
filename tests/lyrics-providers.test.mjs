import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  combineTranslatedLrc,
  normalizeMetadata,
  pickBestLyricsCandidate,
  scoreLyricsCandidate,
  selectDiverseLyricsCandidates,
} from "../.tmp/visualizer-tests/utils/lyricsProviders.js";
import { matchAmllIndex, parseAmllTtmlIndex } from "../.tmp/visualizer-tests/utils/amllTtml.js";

const query = {
  title: "The Chain",
  artist: "Fleetwood Mac",
  album: "Rumours",
  duration: 270,
};

function candidate(overrides = {}) {
  const base = {
    id: "lrclib:1",
    providerId: "lrclib",
    providerName: "LRCLIB",
    title: "The Chain",
    artist: "Fleetwood Mac",
    album: "Rumours",
    duration: 270.4,
    instrumental: false,
    formatHint: "lrc",
    content: "[00:01.00]Listen to the wind blow",
  };
  const value = { ...base, ...overrides };
  return { ...value, score: scoreLyricsCandidate(query, value) };
}

test("provider metadata normalization ignores common edition suffixes", () => {
  assert.equal(normalizeMetadata("The Chain (2013 Remaster)"), "the chain");
  assert.equal(normalizeMetadata("Song feat. Guest"), "song");
});

test("an exact metadata and duration match receives a near-perfect score", () => {
  const score = scoreLyricsCandidate(query, candidate());
  assert.ok(score.total >= 99);
  assert.equal(score.title, 100);
  assert.equal(score.artist, 100);
});

test("duration contributes an explainable mismatch penalty", () => {
  const close = candidate({ duration: 270.5 });
  const wrongEdition = candidate({ id: "lrclib:2", duration: 313 });
  assert.ok(close.score.duration > wrongEdition.score.duration);
  assert.ok(close.score.total > wrongEdition.score.total);
});

test("automatic selection rejects weak matches below the threshold", () => {
  const weak = candidate({
    title: "Unrelated Song",
    artist: "Different Artist",
    album: "Other Album",
  });
  assert.equal(pickBestLyricsCandidate([weak]), null);
});

test("automatic selection ignores instrumental and empty candidates", () => {
  const valid = candidate();
  const instrumental = candidate({ id: "lrclib:2", instrumental: true });
  const empty = candidate({ id: "lrclib:3", content: "" });
  assert.equal(pickBestLyricsCandidate([instrumental, empty, valid])?.id, valid.id);
});

test("manual result trimming preserves the best candidate from every provider", () => {
  const candidates = [
    candidate({ id: "lrclib:1" }),
    candidate({ id: "lrclib:2" }),
    candidate({ id: "lrclib:3" }),
    candidate({ id: "qq:1", providerId: "qq", providerName: "QQ 音乐" }),
    candidate({ id: "netease:1", providerId: "netease", providerName: "网易云音乐" }),
  ];
  const selected = selectDiverseLyricsCandidates(candidates, 4);

  assert.equal(selected.length, 4);
  assert.deepEqual(new Set(selected.map((item) => item.providerId)), new Set(["lrclib", "qq", "netease"]));
});

test("translated LRC keeps the original line before its translation", () => {
  assert.equal(
    combineTranslatedLrc(" [00:01.00]Hello ", " [00:01.00]你好 "),
    "[00:01.00]Hello\n[00:01.00]你好",
  );
  assert.equal(combineTranslatedLrc("[00:01.00]Hello", "  "), "[00:01.00]Hello");
  assert.equal(combineTranslatedLrc("", "[00:01.00]你好"), "");
});

test("AMLL JSONL index parsing keeps safe searchable metadata", () => {
  const entries = parseAmllTtmlIndex([
    JSON.stringify({
      metadata: [
        ["album", ["Idol"]],
        ["artists", ["YOASOBI", "Guest"]],
        ["musicName", ["Idol"]],
        ["ncmMusicId", ["2048982668"]],
      ],
      rawLyricFile: "1689089845000-39523898-31c2fa0c.ttml",
    }),
    "not json",
    JSON.stringify({ metadata: [["musicName", ["Unsafe"]]], rawLyricFile: "../unsafe.ttml" }),
  ].join("\n"));

  assert.deepEqual(entries, [{
    rawLyricFile: "1689089845000-39523898-31c2fa0c.ttml",
    title: "Idol",
    artist: "YOASOBI / Guest",
    album: "Idol",
    neteaseId: "2048982668",
  }]);
});

test("AMLL projected fields and raw JSONL share validation and display semantics", () => {
  const row = {
    rawLyricFile: "001.ttml", title: "  歌名 ", artists: ["甲", "", " 乙 "], album: "  ", neteaseId: " 42 ",
  };
  const raw = JSON.stringify({ rawLyricFile: row.rawLyricFile, metadata: [
    ["album", ["old"]], ["album", [row.album]], ["album", "invalid"], ["musicName", [0, row.title]],
    ["artists", [false, ...row.artists]], ["ncmMusicId", [row.neteaseId]], ["ignored", ["other"]],
  ] });
  const expected = [{ rawLyricFile: "001.ttml", title: "歌名", artist: "甲 / 乙", album: undefined, neteaseId: "42" }];
  assert.deepEqual(parseAmllTtmlIndex("\uFEFF" + raw + "\r\nnull\n{}"), expected);
  assert.deepEqual(parseAmllTtmlIndex([row, { ...row, rawLyricFile: "../outside.ttml" },
    { ...row, title: null }, { ...row, artists: [" "] }]), expected);
});

test("AMLL early rejection preserves exhaustive scores, duplicate versions and the top four", () => {
  const titles = ["信号", "信號", "信号 (Live)", "◯", "Signal", "Signal A", "Signal B", "Ｓｉｇｎａｌ", "123"];
  const artists = ["Artist", "Artist / Duo", "艺人"];
  const rows = titles.flatMap(title => artists.flatMap(artist => [undefined, "Set", "Other"].flatMap(album =>
    ["a", "b"].map(version => ({ title, artist, album, rawLyricFile: version + ".ttml" })))));
  for (let i = 0; i < rows.length; i++) rows[i].rawLyricFile = String(i).padStart(4, "0") + rows[i].rawLyricFile;
  rows.push({ ...rows[0], neteaseId: "123", rawLyricFile: "0000c.ttml" });
  const ordered = [...rows].sort((a, b) => b.rawLyricFile.localeCompare(a.rawLyricFile));
  for (const title of titles) {
    for (const album of [undefined, "Set"]) {
      const q = { title, artist: "Artist", album };
      const seen = new Set();
      const all = ordered.filter(entry => {
        const key = [entry.title, entry.artist, entry.album ?? "", entry.neteaseId ?? ""].join("\0");
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).map(entry => ({ entry, score: scoreLyricsCandidate(q, entry) }))
        .sort((a, b) => b.score.total - a.score.total || b.entry.rawLyricFile.localeCompare(a.entry.rawLyricFile));
      for (const threshold of [0, 55, 72, 100]) {
        assert.deepEqual(matchAmllIndex(rows, q, threshold), all.filter(x => x.score.total >= threshold).slice(0, 4));
      }
    }
  }
});

test("AMLL skips artist and album scoring only for mathematically unreachable rows", () => {
  let reads = 0;
  const impossible = { title: "zzzzzzzz", get artist() { reads++; return "Artist"; }, album: "Set", rawLyricFile: "1.ttml" };
  const q = { title: "aaaaaaaa", artist: "Artist", album: "Set" };
  assert.deepEqual(matchAmllIndex([impossible], q, 55), []);
  assert.equal(reads, 0);
  const borderline = { title: "axxxxxxxxx", artist: "Artist", album: "Set", rawLyricFile: "2.ttml" };
  const rounded = scoreLyricsCandidate(q, borderline);
  assert.deepEqual(matchAmllIndex([borderline], q, rounded.total)[0].score, rounded);
});

test("AMLL rejects unrelated rows before ordering files or building provider links", () => {
  const query = { title: "signal", artist: "fixture", album: "collection" };
  let filenames = 0;
  const rows = Array.from({ length: 3500 }, (_, i) => ({
    title: String(i), artist: query.artist, album: query.album,
    get rawLyricFile() { filenames++; return `${i}.ttml`; },
  }));
  rows.push({ ...query, rawLyricFile: "match.ttml" });
  const matches = matchAmllIndex(rows, query, 55);
  assert.deepEqual(matches.map(m => m.entry.rawLyricFile), ["match.ttml"]);
  assert.equal(filenames, 0, "no filename work for rejected candidates");
});

test("QQ provider keeps a legacy search fallback for internal API failures", () => {
  const providersSource = readFileSync("src/lyrics/providers.ts", "utf8");
  assert.ok(providersSource.includes("QQ_LEGACY_SEARCH_URL"));
  assert.ok(providersSource.includes("response.req_1?.code !== 0"));
  assert.ok(providersSource.includes("fallback.data?.song?.list"));
});
